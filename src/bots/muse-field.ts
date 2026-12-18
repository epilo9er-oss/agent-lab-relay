import type { RegisteredRequest } from "../linear/config";
import { loadFieldIntakeConfig, type FieldSecrets } from "../linear/field-config";

/**
 * field-muse mode (AGE-33): the relay side of the stage 3 test ("Muse
 * alone").
 *
 * - Intake and observation are the same as field-observe and field-grok.
 * - `GET /v1/muse/signal` answers here (it is 404 in the other field modes),
 *   so Muse's hook can read the real sequence.
 * - No bot is ever called. To let one isolated result raise the sequence,
 *   the send step can be switched to a STAND-IN: the request is passed
 *   through the Grok adapter to the recording transport (RelayStore.mockSender,
 *   `mock_sends` table, key redacted), which answers 200 without any network
 *   call. The request becomes `acknowledged`, so the one approved result
 *   reply in its thread is confirmed and raises the sequence by one.
 *
 * The stand-in is on only when every switch holds; any one missing turns it
 * off (requests stay `pending`, a result reply is held `result_before_send`
 * and the sequence does not move):
 *
 * 1. `RELAY_MODE` is `field-muse`.
 * 2. `RELAY_DISPATCH` is exactly `standin` (`off` in wrangler.jsonc).
 * 3. The intake scope Secrets load (same rules as field-observe).
 */
export const FIELD_MUSE_MODE = "field-muse";
export const STANDIN_DISPATCH_SWITCH = "standin";

export interface FieldMuseEnv extends FieldSecrets {
  RELAY_MODE?: unknown;
  RELAY_DISPATCH?: unknown;
}

export type FieldMuseResult =
  | { ok: true; lookup: (requestId: string) => RegisteredRequest | undefined }
  | { ok: false; state: "off" | "misconfigured"; problems: string[] };

export function loadFieldMuseSetup(env: FieldMuseEnv): FieldMuseResult {
  if (env.RELAY_MODE !== FIELD_MUSE_MODE || env.RELAY_DISPATCH !== STANDIN_DISPATCH_SWITCH) {
    return { ok: false, state: "off", problems: [] };
  }
  const scope = loadFieldIntakeConfig(env);
  if (!scope.ok) return { ok: false, state: "misconfigured", problems: scope.problems };
  const requests = scope.config.requests;
  return { ok: true, lookup: (id) => requests.find((r) => r.requestId === id) };
}
