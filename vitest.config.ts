import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Second layer behind test/setup.ts: any outbound request from the
        // Worker runtime is answered here and never reaches the network.
        outboundService() {
          return new Response("Real network access is disabled in tests", {
            status: 599,
          });
        },
      },
    }),
  ],
});
