import type { SignalRead } from "./relay-store";

/**
 * GET /v1/muse/signal
 *
 * The one public read for Muse's lightweight hook. It answers only
 *
 *   {"v":1,"seq":<non-negative safe integer>}
 *
 * with `Cache-Control: no-store`. Nothing else is ever in a 200 body: no
 * pending flag, no issue, comment or account ID, no comment text, no key.
 * Anyone who knows the URL can read the number; it grants nothing. A
 * change tells Muse to check Linear through its own authenticated
 * connection.
 *
 * - Too many reads (see RelayStore.readSignal): 429 with Retry-After.
 * - A stored value that is not a non-negative safe integer: 503. Muse
 *   keeps its last good value.
 * - Any method but GET: 405. The query string is ignored.
 */

export const MUSE_SIGNAL_PATH = "/v1/muse/signal";
export const SIGNAL_VERSION = 1;

export interface SignalSource {
  readSignal(now: number): Promise<SignalRead>;
}

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function respond(body: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", ...extra },
  });
}

/** True for a value the signal may publish. */
export function isPublishableSeq(seq: unknown): seq is number {
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0;
}

export async function handleMuseSignal(request: Request, source: SignalSource, now: () => number): Promise<Response> {
  if (request.method !== "GET") {
    return respond(JSON.stringify({ error: "method_not_allowed" }), 405, { allow: "GET" });
  }
  let read: SignalRead;
  try {
    read = await source.readSignal(now());
  } catch {
    return respond(JSON.stringify({ error: "signal_unavailable" }), 503);
  }
  if (!read.ok) {
    return respond(JSON.stringify({ error: "rate_limited" }), 429, { "retry-after": String(read.retryAfterSeconds) });
  }
  if (!isPublishableSeq(read.seq)) return respond(JSON.stringify({ error: "signal_unavailable" }), 503);
  // Built field by field, so nothing else can slip into the body.
  return respond(JSON.stringify({ v: SIGNAL_VERSION, seq: read.seq }), 200);
}
