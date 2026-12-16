import { env } from "cloudflare:test";
import { afterEach } from "vitest";

/**
 * Returns and clears the outbound requests recorded by the miniflare
 * `outboundService` in vitest.config.ts.
 */
export async function takeBlockedAttempts(): Promise<string[]> {
  const res = await env.NET_GUARD.fetch("http://net-guard.test/take");
  return (await res.json()) as string[];
}

// Fail any test that tried to make a real external request. This runs after
// the test body, so it catches attempts whose errors were swallowed.
afterEach(async () => {
  const attempts = await takeBlockedAttempts();
  if (attempts.length > 0) {
    throw new Error(`Test attempted real network request(s): ${attempts.join(", ")}`);
  }
});
