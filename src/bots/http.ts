import { DEFAULT_SEND_TIMEOUT_MS } from "../dispatch";
import { OutboundBlockedError } from "../outbound";
import type { HttpTransport } from "./grok";

/**
 * The relay's one real HTTP transport (AGE-32), used only by the Grok
 * sender in field-grok mode with sending switched on.
 *
 * It is bound to a single URL when it is made: a call to any other URL is
 * refused with OutboundBlockedError before anything leaves the Worker, so a
 * reference, an event or a comment can never choose where a request goes.
 * Redirects are never followed (the Bearer key would go with them), and the
 * call is aborted a little after the send timeout so a hung connection does
 * not stay open; the store has already recorded `send_timeout` by then and
 * never sends again on its own.
 *
 * `fetchImpl` exists for tests, which pass a stub. Production uses the
 * runtime's fetch.
 */
export function createFetchTransport(
  allowedUrl: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  abortAfterMs: number = DEFAULT_SEND_TIMEOUT_MS + 1_000,
): HttpTransport {
  return async (url, init) => {
    if (url !== allowedUrl) throw new OutboundBlockedError(url);
    return fetchImpl(allowedUrl, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(abortAfterMs),
    });
  };
}
