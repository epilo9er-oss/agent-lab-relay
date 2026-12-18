import type { DispatchSender } from "../dispatch";
import type { RegisteredRequest } from "../linear/config";
import { loadFieldIntakeConfig, type FieldSecrets } from "../linear/field-config";
import { routeByTarget } from "./connections";
import { createGrokSender, validateGrokConnection, type GrokConnection } from "./grok";
import { createFetchTransport } from "./http";
import { MOCK_GROK_CONNECTION } from "./mock-grok";

/**
 * Send setup for the field-grok mode (AGE-32): the Grok-only real send test.
 *
 * Sending is on only when every switch below is set; any one missing or
 * wrong turns it off, and nothing is claimed or sent:
 *
 * 1. `RELAY_MODE` is `field-grok` (a deployment variable).
 * 2. `RELAY_DISPATCH` is exactly `grok` (a deployment variable; `off` in
 *    wrangler.jsonc, so a plain deploy sends nothing).
 * 3. The intake scope loads (Secrets `LINEAR_WEBHOOK_SECRET`,
 *    `RELAY_INTAKE_SCOPE`, the same rules as field-observe).
 * 4. The Grok connection is valid (Secrets `GROK_WEBHOOK_URL`,
 *    `GROK_WEBHOOK_KEY`): an https URL without user info or fragment, not
 *    the synthetic mock URL, and a key of at least 16 characters.
 *
 * Only the `Grok` label gets an adapter. Any other target in the scope is
 * refused before any call (`no_connection` -> held). The registration used
 * for the re-check right before sending is read from the same Secret scope
 * as the intake, so deactivating a request there stops it.
 */
export const FIELD_GROK_MODE = "field-grok";
export const GROK_DISPATCH_SWITCH = "grok";

export interface FieldGrokEnv extends FieldSecrets {
  RELAY_MODE?: unknown;
  RELAY_DISPATCH?: unknown;
  GROK_WEBHOOK_URL?: unknown;
  GROK_WEBHOOK_KEY?: unknown;
}

export interface FieldGrokSetup {
  sender: DispatchSender;
  lookup: (requestId: string) => RegisteredRequest | undefined;
}

export type FieldGrokResult =
  | { ok: true; setup: FieldGrokSetup }
  /** `off`: not field-grok, or the switch is not `grok`. `misconfigured`: switched on but unusable. */
  | { ok: false; state: "off" | "misconfigured"; problems: string[] };

export function loadFieldGrokSetup(
  env: FieldGrokEnv,
  fetchImpl?: typeof fetch,
): FieldGrokResult {
  if (env.RELAY_MODE !== FIELD_GROK_MODE || env.RELAY_DISPATCH !== GROK_DISPATCH_SWITCH) {
    return { ok: false, state: "off", problems: [] };
  }
  const problems: string[] = [];
  const scope = loadFieldIntakeConfig(env);
  if (!scope.ok) problems.push(...scope.problems);

  let conn: GrokConnection | null = null;
  const url = env.GROK_WEBHOOK_URL;
  const key = env.GROK_WEBHOOK_KEY;
  if (typeof url !== "string" || url === "") problems.push("GROK_WEBHOOK_URL is missing");
  if (typeof key !== "string" || key === "") problems.push("GROK_WEBHOOK_KEY is missing");
  if (typeof url === "string" && url !== "" && typeof key === "string" && key !== "") {
    try {
      conn = validateGrokConnection({ url, bearerKey: key });
    } catch (err) {
      // validateGrokConnection never puts the key in its message.
      problems.push(err instanceof Error ? err.message : "invalid Grok connection");
    }
    if (url === MOCK_GROK_CONNECTION.url || key === MOCK_GROK_CONNECTION.bearerKey) {
      problems.push("Grok connection reuses a value of the local mock");
    }
  }
  if (problems.length > 0 || !scope.ok || !conn) return { ok: false, state: "misconfigured", problems };

  const requests = scope.config.requests;
  const adapters = { Grok: createGrokSender(conn, createFetchTransport(conn.url, fetchImpl)) };
  return {
    ok: true,
    setup: {
      sender: routeByTarget(adapters),
      lookup: (id) => requests.find((r) => r.requestId === id),
    },
  };
}
