import type { GrokConnection } from "./grok";

/**
 * Synthetic Grok connection for local mock mode and tests.
 *
 * The URL uses the reserved `.invalid` domain and the key is not a
 * credential. The relay pairs this connection only with a recording
 * transport that makes no network call (see RelayStore.mockSender). A real
 * deployment sets its own URL and key (GROK_WEBHOOK_URL, GROK_WEBHOOK_KEY)
 * and never uses these values.
 */
export const MOCK_GROK_CONNECTION: GrokConnection = {
  url: "https://grok-routine.invalid/v1/review-request",
  bearerKey: "fake-grok-key-for-local-mock",
};
