import { OutboundBlockedError, sendOutbound } from "./outbound";
import type { MockEventInput } from "./relay-store";
import { handleLinearEvent, type IntakeStore } from "./linear/intake";
import { MOCK_INTAKE_CONFIG } from "./linear/mock-fixture";
import { FIELD_GROK_MODE } from "./bots/grok-field";
import { FIELD_MUSE_MODE } from "./bots/muse-field";
import { loadFieldIntakeConfig } from "./linear/field-config";
import { handleMuseSignal, MUSE_SIGNAL_PATH } from "./muse-signal";

export { RelayStore } from "./relay-store";

const STORE_NAME = "default";
/** Local development and tests only. Never deployed (see wrangler.jsonc). */
const LOCAL_MOCK_MODE = "local-mock";
/**
 * AGE-31 field test: real Linear deliveries are checked against the scope
 * in Workers Secrets and observed. Mock routes and the Muse sequence stay
 * 404, and nothing is sent (sending runs only in local mock mode).
 */
const FIELD_OBSERVE_MODE = "field-observe";
/**
 * AGE-32 Grok-only send test: the same intake and observation as
 * field-observe, plus the Grok send step, which stays off unless
 * RELAY_DISPATCH is `grok` and the Grok Secrets are valid (see
 * src/bots/grok-field.ts). Mock routes and the Muse sequence stay 404.
 */
/**
 * AGE-33 Muse-only test: the same intake and observation, plus the public
 * Muse sequence. No bot is called; the send step is at most a no-network
 * stand-in (see src/bots/muse-field.ts).
 */
const FIELD_MODES = new Set([FIELD_OBSERVE_MODE, FIELD_GROK_MODE, FIELD_MUSE_MODE]);
/** Modes where GET /v1/muse/signal answers. Everywhere else it is 404. */
const SIGNAL_MODES = new Set([LOCAL_MOCK_MODE, FIELD_MUSE_MODE]);
const MOCK_ROUTES = new Set(["/mock/events", "/mock/notify"]);
const LINEAR_EVENTS_PATH = "/v1/linear/events";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function getStore(env: Env) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(STORE_NAME));
}

function parseEvent(body: unknown): MockEventInput | null {
  if (typeof body !== "object" || body === null) return null;
  const { id, kind, payload } = body as Record<string, unknown>;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  if (typeof kind !== "string" || kind.length === 0 || kind.length > 100) return null;
  return { id, kind, payloadJson: JSON.stringify(payload ?? null) };
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, mode: env.RELAY_MODE });
    }

    // Mock routes exist only in local mock mode. In any other mode, or when
    // RELAY_MODE is missing, they answer 404 before touching storage or
    // attempting to send anything.
    if (MOCK_ROUTES.has(url.pathname) && env.RELAY_MODE !== LOCAL_MOCK_MODE) {
      return json({ error: "not_found" }, 404);
    }

    // Linear webhook intake. Local mock mode checks deliveries against the
    // synthetic fixture. The field modes check them against the scope in
    // Workers Secrets and never reads the fixture; if a Secret is missing or
    // invalid it refuses every delivery with 503 before reading the body or
    // opening storage. In any other mode the route does not exist.
    if (url.pathname === LINEAR_EVENTS_PATH) {
      // The store is opened only when a delivery gets as far as saving, so a
      // request refused earlier (413, 401, 400) never touches storage.
      const store: IntakeStore = {
        claim: (claim) => getStore(env).claim(claim),
        recordReceipt: (receipt) => getStore(env).recordReceipt(receipt),
        submitResult: (result) => getStore(env).submitResult(result),
      };
      if (env.RELAY_MODE === LOCAL_MOCK_MODE) {
        return handleLinearEvent(request, { config: MOCK_INTAKE_CONFIG, store, now: Date.now });
      }
      if (FIELD_MODES.has(env.RELAY_MODE)) {
        const loaded = loadFieldIntakeConfig(env);
        if (!loaded.ok) {
          // Names of the failed checks only, never a value.
          console.warn(`${env.RELAY_MODE} intake not configured: ${loaded.problems.join("; ")}`);
          return Response.json(
            { error: "intake_not_configured" },
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
        return handleLinearEvent(request, {
          config: loaded.config,
          store,
          now: Date.now,
          observe: (observation) => getStore(env).recordObservation(observation),
          observeStale: (record) => getStore(env).recordStaleDelivery(record),
        });
      }
      return json({ error: "not_found" }, 404);
    }

    // Muse's public sequence. It exists only in local mock mode and in the
    // field-muse test mode (AGE-33); in any other mode it is 404 and opens
    // no store.
    if (url.pathname === MUSE_SIGNAL_PATH) {
      if (!SIGNAL_MODES.has(env.RELAY_MODE)) return json({ error: "not_found" }, 404);
      return handleMuseSignal(request, { readSignal: (now) => getStore(env).readSignal(now) }, Date.now);
    }

    if (url.pathname === "/mock/events") {
      if (request.method === "POST") {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        const event = parseEvent(body);
        if (!event) return json({ error: "invalid_event" }, 400);
        const result = await getStore(env).record(event);
        return json(result, result.stored ? 201 : 200);
      }
      if (request.method === "GET") {
        const events = await getStore(env).list();
        return json({
          events: events.map(({ payloadJson, ...rest }) => ({
            ...rest,
            payload: JSON.parse(payloadJson),
          })),
        });
      }
      return json({ error: "method_not_allowed" }, 405);
    }

    // Demonstrates the outbound guard: any attempt to notify an external
    // service is refused while the relay runs in local mock mode.
    if (request.method === "POST" && url.pathname === "/mock/notify") {
      try {
        await sendOutbound("https://reviewer.invalid/notify", { method: "POST" });
        return json({ sent: true });
      } catch (err) {
        if (err instanceof OutboundBlockedError) {
          return json({ sent: false, error: "outbound_blocked" }, 503);
        }
        throw err;
      }
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
