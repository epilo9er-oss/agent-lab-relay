import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { takeBlockedAttempts } from "./setup";

const relay = exports.default;

// Calling the handler directly needs the runtime's incoming-request type.
type IncomingRequest = Parameters<typeof worker.fetch>[0];
const incoming = (input: string, init?: RequestInit) =>
  new Request(input, init) as IncomingRequest;

function postEvent(body: unknown) {
  return relay.fetch("http://relay.test/mock/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("relay Worker (local mock)", () => {
  it("reports health in local mock mode", async () => {
    const res = await relay.fetch("http://relay.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: "local-mock" });
  });

  it("stores and lists a synthetic event over HTTP", async () => {
    const post = await postEvent({ id: "evt-http-1", kind: "review.requested", payload: { demo: true } });
    expect(post.status).toBe(201);
    expect(await post.json()).toEqual({ stored: true, duplicate: false });

    const again = await postEvent({ id: "evt-http-1", kind: "review.requested" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ stored: false, duplicate: true });

    const list = await relay.fetch("http://relay.test/mock/events");
    const body = (await list.json()) as { events: { id: string; payload: unknown }[] };
    expect(body.events.find((e) => e.id === "evt-http-1")?.payload).toEqual({ demo: true });
  });

  it("stores one row when the same id arrives three times at once", async () => {
    const event = { id: "evt-concurrent", kind: "review.requested", payload: { n: 1 } };
    const responses = await Promise.all([postEvent(event), postEvent(event), postEvent(event)]);
    const results = (await Promise.all(responses.map((r) => r.json()))) as {
      stored: boolean;
      duplicate: boolean;
    }[];

    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(results.filter((r) => r.stored)).toHaveLength(1);
    expect(results.filter((r) => r.duplicate)).toHaveLength(2);

    const list = await relay.fetch("http://relay.test/mock/events");
    const { events } = (await list.json()) as { events: { id: string }[] };
    expect(events.filter((e) => e.id === "evt-concurrent")).toHaveLength(1);
  });
});

describe("input validation", () => {
  it.each([
    ["malformed JSON", "not json"],
    ["a non-object body", JSON.stringify(["evt-1", "review.requested"])],
    ["a missing id", { kind: "review.requested" }],
    ["a missing kind", { id: "evt-1" }],
    ["an empty id", { id: "", kind: "review.requested" }],
    ["a non-string kind", { id: "evt-1", kind: 42 }],
    ["an id over 200 characters", { id: "x".repeat(201), kind: "review.requested" }],
    ["a kind over 100 characters", { id: "evt-1", kind: "k".repeat(101) }],
  ])("rejects %s with 400", async (_label, body) => {
    const res = await postEvent(body);
    expect(res.status).toBe(400);
  });

  it("accepts an id and kind at the maximum length", async () => {
    const res = await postEvent({ id: "x".repeat(200), kind: "k".repeat(100) });
    expect(res.status).toBe(201);
  });

  it("answers PUT /mock/events with 405", async () => {
    const res = await relay.fetch("http://relay.test/mock/events", {
      method: "PUT",
      body: JSON.stringify({ id: "evt-put", kind: "review.requested" }),
    });
    expect(res.status).toBe(405);
  });
});

describe("mock routes outside local mock mode", () => {
  // A store binding that fails the test if anything tries to use it.
  const untouchableStore = new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(`RELAY_STORE.${String(prop)} used outside local mock mode`);
      },
    },
  ) as Env["RELAY_STORE"];

  const otherModes: [string, string | undefined][] = [
    ["RELAY_MODE is missing", undefined],
    ["RELAY_MODE is production", "production"],
    ["RELAY_MODE is an empty string", ""],
  ];

  const requests: [string, () => IncomingRequest][] = [
    [
      "POST /mock/events",
      () =>
        incoming("http://relay.test/mock/events", {
          method: "POST",
          body: JSON.stringify({ id: "evt-gated", kind: "review.requested" }),
        }),
    ],
    ["GET /mock/events", () => incoming("http://relay.test/mock/events")],
    ["PUT /mock/events", () => incoming("http://relay.test/mock/events", { method: "PUT" })],
    ["POST /mock/notify", () => incoming("http://relay.test/mock/notify", { method: "POST" })],
  ];

  for (const [modeLabel, mode] of otherModes) {
    for (const [routeLabel, makeRequest] of requests) {
      it(`${routeLabel} returns 404 when ${modeLabel}`, async () => {
        const gatedEnv = { ...env, RELAY_MODE: mode, RELAY_STORE: untouchableStore } as unknown as Env;
        const res = await worker.fetch(makeRequest(), gatedEnv);
        expect(res.status).toBe(404);
        expect(await takeBlockedAttempts()).toEqual([]);
      });
    }
  }

  it("the same routes still work in local mock mode", async () => {
    const res = await worker.fetch(incoming("http://relay.test/mock/events"), env);
    expect(res.status).toBe(200);
  });
});
