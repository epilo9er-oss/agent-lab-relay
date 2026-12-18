// Workers Secrets read by the field modes (AGE-31 field-observe, AGE-32
// field-grok, AGE-33 field-muse; the two GROK_ values only by field-grok). They are not in
// wrangler.jsonc, so `wrangler types` does not list them. All are optional:
// a missing intake value makes the intake refuse deliveries (see
// src/linear/field-config.ts), and a missing Grok value keeps sending off
// (src/bots/grok-field.ts). Set them with
// `npx wrangler secret put <NAME> --env <test|grok|muse>`.
declare namespace Cloudflare {
  interface Env {
    LINEAR_WEBHOOK_SECRET?: string;
    RELAY_INTAKE_SCOPE?: string;
    /** AGE-32 field-grok only: the Grok routine webhook URL (kept out of the repository). */
    GROK_WEBHOOK_URL?: string;
    /** AGE-32 field-grok only: the Bearer key of that routine. */
    GROK_WEBHOOK_KEY?: string;
  }
}
interface Env {
  LINEAR_WEBHOOK_SECRET?: string;
  RELAY_INTAKE_SCOPE?: string;
  GROK_WEBHOOK_URL?: string;
  GROK_WEBHOOK_KEY?: string;
}
