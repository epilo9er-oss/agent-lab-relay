import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const worker = exports.default;

describe("relay Worker (local mock)", () => {
  it("reports health in local mock mode", async () => {
    const res = await worker.fetch("http://relay.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: "local-mock" });
  });

  it("stores and lists a synthetic event over HTTP", async () => {
    const post = await worker.fetch("http://relay.test/mock/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "evt-http-1", kind: "review.requested", payload: { demo: true } }),
    });
    expect(post.status).toBe(201);
    expect(await post.json()).toEqual({ stored: true, duplicate: false });

    const again = await worker.fetch("http://relay.test/mock/events", {
      method: "POST",
      body: JSON.stringify({ id: "evt-http-1", kind: "review.requested" }),
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ stored: false, duplicate: true });

    const list = await worker.fetch("http://relay.test/mock/events");
    const body = (await list.json()) as { events: { id: string; payload: unknown }[] };
    expect(body.events.find((e) => e.id === "evt-http-1")?.payload).toEqual({ demo: true });
  });

  it("rejects malformed events", async () => {
    const res = await worker.fetch("http://relay.test/mock/events", {
      method: "POST",
      body: "not json",
    });
    expect(res.status).toBe(400);
  });
});
