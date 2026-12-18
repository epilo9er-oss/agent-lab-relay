import { renderRequestComment, type IntakeConfig, type RegisteredRequest } from "./config";
import { readBodyWithLimit } from "./body";
import { optionalIsoTime, type RelayCommentEvent } from "./event";
import { confirmationRequestId, looksLikeConfirmation } from "./confirmation";
import {
  describeDelivery,
  describeStaleDelivery,
  type DeliveryObservation,
  type ObservedDelivery,
  type StaleDelivery,
  type StaleDeliveryRecord,
} from "./observe";
import { looksLikeResult, parseResultComment, type ParsedResult } from "./result";
import { verifyLinearSignature } from "./signature";

/**
 * POST /v1/linear/events
 *
 * Order of checks, each on every delivery including retries:
 *   0. Body size, counted on the bytes actually read -> 413 over the limit
 *   1. Signature over the raw body bytes            -> 401 on failure
 *   2. JSON shape and required envelope fields      -> 400 on failure
 *   3. webhookTimestamp within 60,000 ms of now     -> 401 on failure
 *   4. Approved source, workspace, Comment.create, issue, registered request
 *      -> 200 with "ignored" or "held" when out of scope or ambiguous
 *   5. Save the pending request and its dispatch reservation
 *      -> 200 once saved, 503 if saving fails or does not finish in time
 *   5'. A reply whose first line is a review result header is checked
 *      against the saved request instead (see ./result.ts and
 *      docs/dispatch.md) -> 200 with the result outcome, 503 on failure.
 *      A PM confirmation reply (./confirmation.ts) is only recorded
 *      (ignored, confirmation_reply) and never changes the sequence
 *
 * Nothing before step 1 passes is used as data, and nothing is saved or
 * sent for a request answered with 400, 401, or 413. An accepted delivery is
 * turned into a `RelayCommentEvent` (see ./event.ts) before it is saved. The Linear-Delivery ID is kept only for
 * tracking: whether a comment was already handled is decided by request ID
 * and comment ID, never by the delivery ID alone.
 */

export const TIMESTAMP_TOLERANCE_MS = 60_000;
/** Linear waits 5 s; saving must finish well before that. */
export const DEFAULT_STORE_TIMEOUT_MS = 4_000;
const MAX_DELIVERY_ID_LENGTH = 200;

/** Short reason codes for deliveries that are answered 200 without a save. */
export type IgnoreReason =
  | "source_not_allowed"
  | "organization_not_allowed"
  | "not_comment"
  | "not_create"
  | "issue_not_allowed"
  | "not_top_level"
  | "general_comment"
  | "unknown_request"
  | "request_inactive"
  | "request_expired"
  | "confirmation_reply";

export type HoldReason =
  | "ambiguous_source"
  | "ambiguous_organization"
  | "ambiguous_comment"
  | "issue_mismatch"
  | "request_mismatch"
  | "conflicting_comment";

/** Why a result comment was held without confirming it. Set by the store. */
export type ResultHoldReason =
  | "result_malformed"
  | "result_mismatch"
  | "result_incomplete"
  | "result_order_unknown"
  | "result_order_invalid"
  | "result_before_send"
  | "result_after_close"
  | "duplicate_result"
  | "sequence_limit";

export interface IntakeClaim {
  requestId: string;
  issueId: string;
  commentId: string;
  deliveryId: string;
  receivedAt: string;
  /** Registered expiry, kept with the request so the send step can re-check it. */
  expiresAt: string;
  /** Registered target label. Not an address or credential. */
  target: string;
  /** When Linear says the comment was created, if known. Used to order results. */
  commentCreatedAt: string | null;
}

/** A reply that looks like a review result, after authentication and scope checks. */
export interface ResultSubmission {
  /** Request ID from the result header; must be registered and active. */
  requestId: string;
  deliveryId: string;
  receivedAt: string;
  issueId: string;
  /** The reply's parent comment, as delivered. */
  parentCommentId: string;
  /** The result comment's own ID. */
  resultCommentId: string;
  /** When Linear says the result comment was created, if known. */
  createdAt: string | null;
  /** Parsed fields, or null when the header matched but the layout did not. */
  parsed: ParsedResult | null;
}

export type ResultOutcome =
  | { outcome: "result_confirmed"; seq: number }
  | { outcome: "duplicate" }
  | { outcome: "held"; reason: ResultHoldReason }
  | { outcome: "ignored"; reason: "unknown_request" };

export type ClaimOutcome = "accepted" | "duplicate" | "reservation_restored" | "conflicting_comment";

export interface IntakeReceipt {
  deliveryId: string;
  receivedAt: string;
  outcome: "ignored" | "held";
  reason: IgnoreReason | HoldReason;
  requestId: string | null;
  commentId: string | null;
}

/** Storage used by the intake. The Worker backs it with the RelayStore DO. */
export interface IntakeStore {
  /**
   * Atomically fixes the comment as the request's comment and thread root,
   * saves the pending request and its dispatch reservation, and records the
   * receipt. Repeated calls for the same comment do not dispatch again.
   */
  claim(claim: IntakeClaim): Promise<{ outcome: ClaimOutcome }>;
  /** Records why a delivery was answered 200 without creating work. */
  recordReceipt(receipt: IntakeReceipt): Promise<void>;
  /**
   * Checks a result reply against the saved request and, for the first
   * valid result, stores its ID and raises the result sequence in one
   * transaction. Records the receipt either way. A store without it
   * treats result replies like any other reply (ignored, not_top_level).
   */
  submitResult?(result: ResultSubmission): Promise<ResultOutcome>;
}

export interface IntakeDeps {
  config: IntakeConfig;
  store: IntakeStore;
  now: () => number;
  storeTimeoutMs?: number;
  /**
   * Observation hook, for tests and inspection only. It is called with the
   * internal event of each delivery that reaches the save step, before the
   * claim result is known, so it also fires for deliveries that turn out to
   * be duplicates, conflicting comments, or 503s. Creating an event is not
   * sending it: the later send step acts on the saved dispatch reservation
   * and its own send permission, never on this hook or the event alone.
   * The hook must not send anything.
   */
  onEvent?: (event: RelayCommentEvent) => void;
  /**
   * Field observation (field-observe mode only). Called once per delivery
   * that passed every refusal check, after its answer is decided, with
   * metadata only (see ./observe.ts). It cannot change the answer: a
   * failure or timeout here is swallowed. Never called for 400/401/413.
   */
  observe?: (observation: DeliveryObservation) => Promise<void>;
  /**
   * Field-observe mode only. Called for a delivery refused 401
   * `stale_timestamp` after its signature was verified, when it is in the
   * approved scope (see describeStaleDelivery). Best effort like `observe`:
   * it cannot change the 401, and it never saves a request, reservation, or
   * sequence, or sends anything.
   */
  observeStale?: (record: StaleDeliveryRecord) => Promise<void>;
}

/** Time allowed for writing one observation row. */
export const OBSERVE_TIMEOUT_MS = 1_000;

type ResponseBody =
  | { outcome: "accepted" | "duplicate"; reason?: "reservation_restored" }
  | { outcome: "ignored"; reason: IgnoreReason }
  | { outcome: "held"; reason: HoldReason | ResultHoldReason }
  | { outcome: "result_confirmed" }
  | { error: string };

function reply(body: ResponseBody, status: number): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

class StoreTimeoutError extends Error {}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Classification =
  | { kind: "ignore"; reason: IgnoreReason; requestId?: string; commentId?: string }
  | { kind: "hold"; reason: HoldReason; requestId?: string; commentId?: string }
  | { kind: "claim"; request: RegisteredRequest; webhookId: string; organizationId: string; issueId: string; commentId: string; body: string }
  | { kind: "result"; request: RegisteredRequest; webhookId: string; organizationId: string; issueId: string; commentId: string; parentId: string; body: string };

const REQUEST_HEADER = /^\[Agent Lab \| review_request \| (R-\d{4}-\d{4})\]$/;

/**
 * Decides what an authenticated, well-formed, fresh event means. Pure:
 * no storage, no clock other than `now`.
 */
export function classifyEvent(
  event: Record<string, unknown>,
  config: IntakeConfig,
  now: number,
): Classification {
  const { webhookId, organizationId, type, action, data } = event;

  if (typeof webhookId !== "string" || webhookId === "") return { kind: "hold", reason: "ambiguous_source" };
  if (webhookId !== config.webhookId) return { kind: "ignore", reason: "source_not_allowed" };
  if (typeof organizationId !== "string" || organizationId === "") {
    return { kind: "hold", reason: "ambiguous_organization" };
  }
  if (organizationId !== config.organizationId) return { kind: "ignore", reason: "organization_not_allowed" };

  if (type !== "Comment") return { kind: "ignore", reason: "not_comment" };
  if (action !== "create") return { kind: "ignore", reason: "not_create" };

  if (!isRecord(data)) return { kind: "hold", reason: "ambiguous_comment" };
  const { id: commentId, issueId, body, parentId } = data;
  if (typeof commentId !== "string" || commentId === "") return { kind: "hold", reason: "ambiguous_comment" };
  if (typeof issueId !== "string" || issueId === "") return { kind: "hold", reason: "ambiguous_comment", commentId };
  if (typeof body !== "string") return { kind: "hold", reason: "ambiguous_comment", commentId };
  if (!config.allowedIssueIds.includes(issueId)) return { kind: "ignore", reason: "issue_not_allowed", commentId };

  // Linear's schema makes parentId nullable (null for a root comment) and its
  // documented Comment example omits the field, so a missing or null
  // parentId is read as a top-level comment, unless a `parent` value says
  // otherwise. An empty string or any other type is ambiguous. The real
  // payload is to be checked in the stage 1 field test.
  const { parent } = data;
  if (typeof parentId === "string" && parentId !== "") {
    // A reply. Only one whose first line is a result header is looked at
    // further. A PM confirmation reply is recorded under its own reason and
    // never reaches the result check, so it cannot change the sequence;
    // every other reply is ignored as before.
    if (!looksLikeResult(body)) {
      if (looksLikeConfirmation(body)) {
        return { kind: "ignore", reason: "confirmation_reply", requestId: confirmationRequestId(body) ?? undefined, commentId };
      }
      return { kind: "ignore", reason: "not_top_level", commentId };
    }
    const requestId = parseResultHeaderRequestId(body);
    const request = config.requests.find((r) => r.requestId === requestId);
    if (!request) return { kind: "ignore", reason: "unknown_request", requestId, commentId };
    if (!request.active) return { kind: "ignore", reason: "request_inactive", requestId, commentId };
    if (now >= Date.parse(request.expiresAt)) return { kind: "ignore", reason: "request_expired", requestId, commentId };
    return { kind: "result", request, webhookId, organizationId, issueId, commentId, parentId, body };
  }
  if (parentId !== undefined && parentId !== null) return { kind: "hold", reason: "ambiguous_comment", commentId };
  if (parent !== undefined && parent !== null) return { kind: "hold", reason: "ambiguous_comment", commentId };

  // Only CRLF becomes LF. Every other character is compared as written.
  const text = body.replace(/\r\n/g, "\n");
  const firstLine = text.split("\n", 1)[0] ?? "";
  const header = REQUEST_HEADER.exec(firstLine);
  if (!header) return { kind: "ignore", reason: "general_comment", commentId };
  const requestId = header[1]!;

  const request = config.requests.find((r) => r.requestId === requestId);
  if (!request) return { kind: "ignore", reason: "unknown_request", requestId, commentId };
  if (!request.active) return { kind: "ignore", reason: "request_inactive", requestId, commentId };
  if (request.issueId !== issueId) return { kind: "hold", reason: "issue_mismatch", requestId, commentId };
  if (now >= Date.parse(request.expiresAt)) return { kind: "ignore", reason: "request_expired", requestId, commentId };
  if (text !== renderRequestComment(request)) return { kind: "hold", reason: "request_mismatch", requestId, commentId };

  return { kind: "claim", request, webhookId, organizationId, issueId, commentId, body };
}

function parseResultHeaderRequestId(body: string): string {
  const firstLine = body.replace(/\r\n/g, "\n").split("\n", 1)[0] ?? "";
  return /요청 (R-\d{4}-\d{4})\]$/.exec(firstLine)?.[1] ?? "";
}

export async function handleLinearEvent(request: Request, deps: IntakeDeps): Promise<Response> {
  const { observe, observeStale } = deps;
  if (!observe && !observeStale) return processDelivery(request, deps);

  const startedAt = deps.now();
  const tap: { seen?: ObservedDelivery; stale?: StaleDelivery } = {};
  const response = await processDelivery(
    request,
    deps,
    (s) => {
      tap.seen = s;
    },
    (s) => {
      tap.stale = s;
    },
  );
  if (tap.stale && observeStale) {
    try {
      const record = describeStaleDelivery(tap.stale, deps.config);
      if (record) await withDeadline(observeStale(record), OBSERVE_TIMEOUT_MS);
    } catch {
      // Best effort; the answer stays 401.
    }
    return response;
  }
  const seen = tap.seen;
  if (!seen || !observe) return response;
  let outcome: string | null = null;
  let reason: string | null = null;
  try {
    const answer = (await response.clone().json()) as { outcome?: unknown; reason?: unknown; error?: unknown };
    outcome = typeof answer.outcome === "string" ? answer.outcome : typeof answer.error === "string" ? answer.error : null;
    reason = typeof answer.reason === "string" ? answer.reason : null;
  } catch {
    // Every intake answer is JSON; leave both null if not.
  }
  try {
    const observation = describeDelivery(
      seen,
      deps.config,
      { status: response.status, outcome, reason },
      Math.max(0, deps.now() - startedAt),
    );
    await withDeadline(observe(observation), OBSERVE_TIMEOUT_MS);
  } catch {
    // Observation is best effort and never changes the answer.
  }
  return response;
}

async function processDelivery(
  request: Request,
  deps: IntakeDeps,
  onSeen?: (seen: ObservedDelivery) => void,
  onStale?: (stale: StaleDelivery) => void,
): Promise<Response> {
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);

  let rawBody: ArrayBuffer;
  try {
    const read = await readBodyWithLimit(request);
    if (!read.ok) return reply({ error: "body_too_large" }, 413);
    rawBody = read.bytes;
  } catch {
    // The client stopped sending or the stream failed partway. Nothing read
    // is used as data, saved, or sent.
    return reply({ error: "unreadable_body" }, 400);
  }
  const signed = await verifyLinearSignature(
    rawBody,
    request.headers.get("linear-signature"),
    deps.config.signingSecret,
  );
  if (!signed) return reply({ error: "invalid_signature" }, 401);

  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBody));
  } catch {
    return reply({ error: "malformed_body" }, 400);
  }
  if (!isRecord(event)) return reply({ error: "malformed_body" }, 400);

  const { webhookTimestamp } = event;
  if (typeof webhookTimestamp !== "number" || !Number.isSafeInteger(webhookTimestamp)) {
    return reply({ error: "malformed_timestamp" }, 400);
  }
  const now = deps.now();
  if (Math.abs(now - webhookTimestamp) > TIMESTAMP_TOLERANCE_MS) {
    // The signature is valid here, so only Linear (or a replay of its
    // delivery) can reach this point.
    onStale?.({ now, headers: request.headers, event });
    return reply({ error: "stale_timestamp" }, 401);
  }

  const deliveryId = request.headers.get("linear-delivery");
  if (!deliveryId || deliveryId.length > MAX_DELIVERY_ID_LENGTH) {
    return reply({ error: "malformed_delivery_id" }, 400);
  }

  const receivedAt = new Date(now).toISOString();
  onSeen?.({ deliveryId, receivedAt, now, bodyBytes: rawBody.byteLength, headers: request.headers, event });
  const classified = classifyEvent(event, deps.config, now);
  const timeoutMs = deps.storeTimeoutMs ?? DEFAULT_STORE_TIMEOUT_MS;
  // Looked up only for result replies; the store may be an RPC stub.
  const result: Classification =
    classified.kind === "result" && typeof deps.store.submitResult !== "function"
      ? { kind: "ignore", reason: "not_top_level", commentId: classified.commentId }
      : classified;

  try {
    if (result.kind === "ignore" || result.kind === "hold") {
      const outcome = result.kind === "ignore" ? "ignored" : "held";
      await withDeadline(
        deps.store.recordReceipt({
          deliveryId,
          receivedAt,
          outcome,
          reason: result.reason,
          requestId: result.requestId ?? null,
          commentId: result.commentId ?? null,
        }),
        timeoutMs,
      );
      return result.kind === "ignore"
        ? reply({ outcome: "ignored", reason: result.reason }, 200)
        : reply({ outcome: "held", reason: result.reason }, 200);
    }

    const relayEvent: RelayCommentEvent = {
      source: "linear",
      deliveryId,
      webhookId: result.webhookId,
      organizationId: result.organizationId,
      kind: "comment.create",
      issueId: result.issueId,
      commentId: result.commentId,
      // Request comments are top-level; result comments are replies.
      parentCommentId: result.kind === "result" ? result.parentId : null,
      body: result.body,
      webhookTimestamp,
      eventCreatedAt: optionalIsoTime(event.createdAt),
      receivedAt,
    };
    // Observation only. Nothing is sent because an event exists.
    deps.onEvent?.(relayEvent);

    if (result.kind === "result") {
      const out = await withDeadline(
        deps.store.submitResult!({
          requestId: result.request.requestId,
          deliveryId,
          receivedAt,
          issueId: relayEvent.issueId,
          parentCommentId: result.parentId,
          resultCommentId: relayEvent.commentId,
          createdAt: relayEvent.eventCreatedAt,
          parsed: parseResultComment(result.body),
        }),
        timeoutMs,
      );
      switch (out.outcome) {
        case "result_confirmed":
          return reply({ outcome: "result_confirmed" }, 200);
        case "duplicate":
          return reply({ outcome: "duplicate" }, 200);
        case "held":
          return reply({ outcome: "held", reason: out.reason }, 200);
        case "ignored":
          return reply({ outcome: "ignored", reason: out.reason }, 200);
      }
    }

    const { outcome } = await withDeadline(
      deps.store.claim({
        requestId: result.request.requestId,
        issueId: relayEvent.issueId,
        commentId: relayEvent.commentId,
        deliveryId: relayEvent.deliveryId,
        receivedAt: relayEvent.receivedAt,
        expiresAt: result.request.expiresAt,
        target: result.request.target,
        commentCreatedAt: relayEvent.eventCreatedAt,
      }),
      timeoutMs,
    );
    switch (outcome) {
      case "accepted":
        return reply({ outcome: "accepted" }, 200);
      case "reservation_restored":
        return reply({ outcome: "accepted", reason: "reservation_restored" }, 200);
      case "duplicate":
        return reply({ outcome: "duplicate" }, 200);
      case "conflicting_comment":
        return reply({ outcome: "held", reason: "conflicting_comment" }, 200);
    }
  } catch {
    // Saving failed or did not finish in time. Nothing is reported as done,
    // and a retry is checked again from step 1.
    return reply({ error: "store_unavailable" }, 503);
  }
}
