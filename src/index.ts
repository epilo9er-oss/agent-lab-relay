import { OutboundBlockedError, sendOutbound } from "./outbound";
import type { MockEventInput } from "./relay-store";
import { handleLinearEvent, type IntakeStore } from "./linear/intake";
import { MOCK_INTAKE_CONFIG } from "./linear/mock-fixture";
import { handleMuseSignal, MUSE_SIGNAL_PATH } from "./muse-signal";

export { RelayStore } from "./relay-store";

const STORE_NAME = "default";
const LOCAL_MOCK_MODE = "local-mock";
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

    // Linear webhook intake. Until a deployment registers its own scope and
    // signing secret, the route runs only in local mock mode against the
    // synthetic fixture; in any other mode it does not exist.
    if (url.pathname === LINEAR_EVENTS_PATH) {
      if (env.RELAY_MODE !== LOCAL_MOCK_MODE) return json({ error: "not_found" }, 404);
      // The store is opened only when a delivery gets as far as saving, so a
      // request refused earlier (413, 401, 400) never touches storage.
      const store: IntakeStore = {
        claim: (claim) => getStore(env).claim(claim),
        recordReceipt: (receipt) => getStore(env).recordReceipt(receipt),
        submitResult: (result) => getStore(env).submitResult(result),
      };
      return handleLinearEvent(request, { config: MOCK_INTAKE_CONFIG, store, now: Date.now });
    }

    // Muse's public sequence. Like the intake, it exists only in local mock
    // mode until a deployment is approved; in any other mode it is 404.
    if (url.pathname === MUSE_SIGNAL_PATH) {
      if (env.RELAY_MODE !== LOCAL_MOCK_MODE) return json({ error: "not_found" }, 404);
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
