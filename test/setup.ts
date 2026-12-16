import { afterEach } from "vitest";

/**
 * Network guard for every test.
 *
 * Replaces the global fetch inside the Workers test runtime. Any request is
 * refused and recorded; after each test the record is checked, so a test
 * fails if the code under test tried to make a real external request, even
 * if that code swallowed the error.
 *
 * The miniflare `outboundService` in vitest.config.ts is a second layer that
 * stops anything that gets past this guard from leaving the machine.
 */
const blockedAttempts: string[] = [];

globalThis.fetch = async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  blockedAttempts.push(url);
  throw new Error(`Real network request blocked in tests: ${url}`);
};

/** Returns and clears the recorded attempts, for tests that expect one. */
export function takeBlockedAttempts(): string[] {
  return blockedAttempts.splice(0);
}

afterEach(() => {
  const attempts = takeBlockedAttempts();
  if (attempts.length > 0) {
    throw new Error(`Test attempted real network request(s): ${attempts.join(", ")}`);
  }
});
