import { renderRequestComment, type IntakeConfig } from "./config";

/**
 * Field observation (AGE-31): one metadata row per delivery that passed the
 * size, signature, envelope, timestamp, and delivery-ID checks, so the real
 * Linear payload can be compared with the design without keeping it.
 *
 * Stored: times, durations, sizes, header values that are timestamps or
 * event names, key NAMES (never values), and, for a registered request
 * comment, whether it matched the expected text and, if not, where it first
 * differed as Unicode code points (U+XXXX) around that spot.
 *
 * Never stored: the comment body or any other text value of the payload,
 * the signature, the secret, the scope. Deliveries refused with 400, 401,
 * or 413 are not observed here (Workers Logs shows their status).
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
  const topLevel = data !== null && (data.parentId === undefined || data.parentId === null);
  let comparedRequestId: string | null = null;
  let diff: ReturnType<typeof compareText> = null;
  if (body !== null && topLevel) {
    const text = body.replace(/\r\n/g, "\n");
    const requestId = REQUEST_HEADER.exec(text.split("\n", 1)[0] ?? "")?.[1];
    const request = config.requests.find((r) => r.requestId === requestId);
    if (request) {
      comparedRequestId = request.requestId;
      diff = compareText(renderRequestComment(request), text);
    }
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
