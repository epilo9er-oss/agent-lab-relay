import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Outbound requests that reached the network boundary during tests.
 *
 * Every fetch made from the Workers runtime (Worker code, Durable Objects, or
 * test code) to anything other than a binding is routed to `outboundService`
 * below. The request is recorded and refused, so it never leaves the machine.
 * test/setup.ts reads the record after each test through the NET_GUARD
 * binding and fails the test if anything was recorded, even when the code
 * under test swallowed the error.
 */
const blockedOutbound: string[] = [];

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // The record above is shared by the whole run; running files one at a
    // time keeps each attempt attributed to the test that made it.
    fileParallelism: false,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        outboundService(request) {
          blockedOutbound.push(`${request.method} ${request.url}`);
          return new Response("Real network access is disabled in tests", { status: 599 });
        },
        // Alarms must not send on their own during tests, whatever the real
        // clock says: tests run the send step explicitly with injected
        // clocks and senders (see test/dispatch.test.ts).
        bindings: { RELAY_DISPATCH: "off" },
        serviceBindings: {
          // Test-only binding: returns and clears the recorded attempts.
          NET_GUARD() {
            const attempts = blockedOutbound.splice(0);
            return Response.json(attempts);
          },
        },
      },
    }),
  ],
});
