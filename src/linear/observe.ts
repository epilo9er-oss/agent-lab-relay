import { renderRequestComment, type IntakeConfig, type RegisteredRequest } from "./config";

/**
 * Field observation (AGE-31): one metadata row per delivery that passed the
 * size, signature, envelope, timestamp, and delivery-ID checks, so the real
 * Linear payload can be compared with the design without keeping it.
 *
 * Stored for every such delivery: times, durations, sizes, header values
 * that are timestamps or event names, key NAMES (never values), the CRLF
 * count of the comment body, and the answer.
 *
 * Part of a comment IS stored in one case: a top-level comment in the
 * approved scope (see comparableRequest) that carries an active registered
 * request header and differs from the registered text. Then, at the first
 * differing code point, up to 7 code points of the expected text and up to
 * 7 of the received text (3 before, the differing one, 3 after) are stored
 * as U+XXXX. They can be turned back into those characters. When the
 * comment matches, or is not compared, none are stored.
 *
 * Never stored: the whole comment body, any other text value of the
 * payload, the signature, the secret, the scope. Deliveries refused with
 * 400 or 413, or with 401 for a bad signature, are not observed. A signed,
 * in-scope delivery refused 401 as stale gets only the minimal record in
 * StaleDeliveryRecord below.
 */
export interface DeliveryObservation {
  deliveryId: string;
  receivedAt: string;
  /** `Linear-Timestamp` header as an integer (ms), or null if absent or not an integer. */
  linearTimestamp: number | null;
  /** Body `webhookTimestamp` (ms). */
  webhookTimestamp: number;
  /** receivedAt minus the header timestamp, ms. */
  headerLagMs: number | null;
  /** receivedAt minus webhookTimestamp, ms. */
  bodyLagMs: number;
  /** From the start of handling to the response, ms. */
  processingMs: number;
  bodyBytes: number;
  /** `Linear-Event` header, cut to 64 characters. */
  linearEvent: string | null;
  /** Sorted top-level key names (at most MAX_KEYS). */
  topKeys: string[];
  /** Sorted key names of `data`, or null when `data` is not an object. */
  dataKeys: string[] | null;
  /** Whether envelope `createdAt` equals `data.createdAt` (null if either is not a string). */
  createdAtMatch: boolean | null;
  /** Digits after the decimal point in envelope `createdAt`, null if not a string. */
  createdAtFractionDigits: number | null;
  dataCreatedAtFractionDigits: number | null;
  /** Number of CRLF pairs in the comment body, null if there is no string body. */
  crlfCount: number | null;
  /** Registered request whose header the comment carries, when top-level and registered. */
  comparedRequestId: string | null;
  /** Comment text (CRLF -> LF) equals the registered text. Null when not compared. */
  commentMatch: boolean | null;
  /** Code point index of the first difference, null when equal or not compared. */
  firstMismatchAt: number | null;
  /** Code points expected around the first difference, e.g. "U+0074 U+003D". */
  expectedAround: string | null;
  /** Code points received around the first difference. */
  actualAround: string | null;
  status: number;
  outcome: string | null;
  reason: string | null;
}

/** What the intake knows about a delivery once it passed every refusal check. */
export interface ObservedDelivery {
  deliveryId: string;
  receivedAt: string;
  now: number;
  bodyBytes: number;
  headers: Headers;
  event: Record<string, unknown>;
}

/** Code points shown on each side of the first difference. */
export const MISMATCH_CONTEXT = 3;
const MAX_EVENT_HEADER = 64;
/** Key names kept per object, and characters kept per name. */
export const MAX_KEYS = 100;
const MAX_KEY_LENGTH = 64;
const REQUEST_HEADER = /^\[Agent Lab \| review_request \| (R-\d{4}-\d{4})\]$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyNames(value: Record<string, unknown>): string[] {
  return Object.keys(value)
    .sort()
    .slice(0, MAX_KEYS)
    .map((k) => k.slice(0, MAX_KEY_LENGTH));
}

function fractionDigits(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /T[^.]*\.(\d+)/.exec(value);
  return m ? m[1]!.length : 0;
}

function codePoints(chars: readonly string[]): string {
  return chars.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
}

/** First differing code point index, or null when equal. */
export function compareText(
  expected: string,
  actual: string,
): { at: number; expectedAround: string; actualAround: string } | null {
  if (expected === actual) return null;
  const e = Array.from(expected);
  const a = Array.from(actual);
  let i = 0;
  while (i < e.length && i < a.length && e[i] === a[i]) i++;
  const from = Math.max(0, i - MISMATCH_CONTEXT);
  return {
    at: i,
    expectedAround: codePoints(e.slice(from, i + MISMATCH_CONTEXT + 1)),
    actualAround: codePoints(a.slice(from, i + MISMATCH_CONTEXT + 1)),
  };
}

/**
 * The registered request a comment may be compared with, or undefined.
 *
 * Only a comment that is in the approved scope is compared: the approved
 * webhook and workspace, `Comment` `create`, a top-level comment (no
 * `parentId`, no `parent`), on the issue registered for the request named in
 * its header, with that request active and not expired. Anything else (a
 * comment on another issue that copies the header, a reply, another
 * workspace) is never compared, so no code point of it is kept.
 */
export function comparableRequest(
  event: Record<string, unknown>,
  data: Record<string, unknown> | null,
  body: string,
  config: IntakeConfig,
  now: number,
): RegisteredRequest | undefined {
  if (data === null) return undefined;
  if (event.webhookId !== config.webhookId || event.organizationId !== config.organizationId) return undefined;
  if (event.type !== "Comment" || event.action !== "create") return undefined;
  if (data.parentId !== undefined && data.parentId !== null) return undefined;
  if (data.parent !== undefined && data.parent !== null) return undefined;
  if (typeof data.issueId !== "string" || !config.allowedIssueIds.includes(data.issueId)) return undefined;
  const firstLine = body.replace(/\r\n/g, "\n").split("\n", 1)[0] ?? "";
  const requestId = REQUEST_HEADER.exec(firstLine)?.[1];
  const request = config.requests.find((r) => r.requestId === requestId);
  if (!request || !request.active || request.issueId !== data.issueId) return undefined;
  if (now >= Date.parse(request.expiresAt)) return undefined;
  return request;
}

export function describeDelivery(
  seen: ObservedDelivery,
  config: IntakeConfig,
  response: { status: number; outcome: string | null; reason: string | null },
  processingMs: number,
): DeliveryObservation {
  const { event } = seen;
  const data = isRecord(event.data) ? event.data : null;
  const headerTs = seen.headers.get("linear-timestamp");
  const linearTimestamp = headerTs !== null && /^\d{1,16}$/.test(headerTs) ? Number(headerTs) : null;
  const webhookTimestamp = event.webhookTimestamp as number;
  const linearEvent = seen.headers.get("linear-event");

  const body = data && typeof data.body === "string" ? data.body : null;
  let comparedRequestId: string | null = null;
  let diff: ReturnType<typeof compareText> = null;
  const request = body === null ? undefined : comparableRequest(event, data, body, config, seen.now);
  if (request && body !== null) {
    comparedRequestId = request.requestId;
    diff = compareText(renderRequestComment(request), body.replace(/\r\n/g, "\n"));
  }

  return {
    deliveryId: seen.deliveryId,
    receivedAt: seen.receivedAt,
    linearTimestamp,
    webhookTimestamp,
    headerLagMs: linearTimestamp === null ? null : seen.now - linearTimestamp,
    bodyLagMs: seen.now - webhookTimestamp,
    processingMs,
    bodyBytes: seen.bodyBytes,
    linearEvent: linearEvent === null ? null : linearEvent.slice(0, MAX_EVENT_HEADER),
    topKeys: keyNames(event),
    dataKeys: data ? keyNames(data) : null,
    createdAtMatch:
      typeof event.createdAt === "string" && data && typeof data.createdAt === "string"
        ? event.createdAt === data.createdAt
        : null,
    createdAtFractionDigits: fractionDigits(event.createdAt),
    dataCreatedAtFractionDigits: data ? fractionDigits(data.createdAt) : null,
    crlfCount: body === null ? null : (body.match(/\r\n/g) ?? []).length,
    comparedRequestId,
    commentMatch: comparedRequestId === null ? null : diff === null,
    firstMismatchAt: diff?.at ?? null,
    expectedAround: diff?.expectedAround ?? null,
    actualAround: diff?.actualAround ?? null,
    status: response.status,
    outcome: response.outcome,
    reason: response.reason,
  };
}

/**
 * Minimal record of a delivery refused 401 `stale_timestamp` (AGE-31 R2),
 * so a Linear retry that keeps the first `webhookTimestamp` can be matched
 * with its first delivery. Kept only when the signature was valid and the
 * delivery is in the approved scope (approved webhook and workspace,
 * `Comment` `create`, an allowed issue). Never kept for a bad signature,
 * 400, 413, or anything out of scope. No body, code point, signature, or
 * secret: only the IDs and times below.
 */
export interface StaleDeliveryRecord {
  deliveryId: string;
  receivedAt: string;
  linearTimestamp: number | null;
  webhookTimestamp: number;
  /** receivedAt minus the header timestamp, ms. */
  headerLagMs: number | null;
  /** receivedAt minus webhookTimestamp, ms (beyond the 60 s window). */
  bodyLagMs: number;
  commentId: string;
}

/** What the intake knows when it refuses a signed delivery as stale. */
export interface StaleDelivery {
  now: number;
  headers: Headers;
  event: Record<string, unknown>;
}

const MAX_ID_LENGTH = 200;

export function describeStaleDelivery(stale: StaleDelivery, config: IntakeConfig): StaleDeliveryRecord | null {
  const { event, headers, now } = stale;
  const data = isRecord(event.data) ? event.data : null;
  if (data === null) return null;
  if (event.webhookId !== config.webhookId || event.organizationId !== config.organizationId) return null;
  if (event.type !== "Comment" || event.action !== "create") return null;
  if (typeof data.issueId !== "string" || !config.allowedIssueIds.includes(data.issueId)) return null;
  const commentId = data.id;
  if (typeof commentId !== "string" || commentId === "" || commentId.length > MAX_ID_LENGTH) return null;
  const deliveryId = headers.get("linear-delivery");
  if (!deliveryId || deliveryId.length > MAX_ID_LENGTH) return null;
  const webhookTimestamp = event.webhookTimestamp as number;
  const headerTs = headers.get("linear-timestamp");
  const linearTimestamp = headerTs !== null && /^\d{1,16}$/.test(headerTs) ? Number(headerTs) : null;
  return {
    deliveryId,
    receivedAt: new Date(now).toISOString(),
    linearTimestamp,
    webhookTimestamp,
    headerLagMs: linearTimestamp === null ? null : now - linearTimestamp,
    bodyLagMs: now - webhookTimestamp,
    commentId,
  };
}
