declare namespace Cloudflare {
  interface Env {
    /** Test-only binding defined in vitest.config.ts. */
    NET_GUARD: Fetcher;
  }
}
