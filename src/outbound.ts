/**
 * Single choke point for every outbound network request the relay makes.
 *
 * At this stage the relay runs only as a local mock, so all outbound sending
 * is blocked. Any code that needs to reach an external service (for example a
 * tracker API or a reviewer agent) must call `sendOutbound` instead of
 * `fetch`, and will receive an `OutboundBlockedError`.
 */
export class OutboundBlockedError extends Error {
  readonly url: string;

  constructor(url: string) {
    super(`Outbound request blocked in local mock mode: ${url}`);
    this.name = "OutboundBlockedError";
    this.url = url;
  }
}

export async function sendOutbound(
  input: string | URL,
  _init?: RequestInit,
): Promise<Response> {
  throw new OutboundBlockedError(String(input));
}
