declare namespace Cloudflare {
  interface Env {
    /** Test-only binding defined in vitest.config.ts. */
    NET_GUARD: Fetcher;
  }
}

/** Vite `?raw` import: the file's text (used to check wrangler.jsonc). */
declare module "*?raw" {
  const text: string;
  export default text;
}
