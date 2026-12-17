// Workers Secrets read by the field-observe mode (AGE-31). They are not in
// wrangler.jsonc, so `wrangler types` does not list them. Both are optional:
// a missing value makes the intake refuse deliveries (see
// src/linear/field-config.ts). Set them with
// `npx wrangler secret put <NAME> --env test`.
declare namespace Cloudflare {
  interface Env {
    LINEAR_WEBHOOK_SECRET?: string;
    RELAY_INTAKE_SCOPE?: string;
  }
}
interface Env {
  LINEAR_WEBHOOK_SECRET?: string;
  RELAY_INTAKE_SCOPE?: string;
}
