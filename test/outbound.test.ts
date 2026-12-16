import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { OutboundBlockedError, sendOutbound } from "../src/outbound";
import { takeBlockedAttempts } from "./setup";

describe("outbound blocking", () => {
  it("sendOutbound refuses every request without touching the network", async () => {
    await expect(sendOutbound("https://example.com/")).rejects.toBeInstanceOf(
      OutboundBlockedError,
    );
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it("the notify route reports the request as blocked and makes no request", async () => {
    const res = await exports.default.fetch("http://relay.test/mock/notify", { method: "POST" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ sent: false, error: "outbound_blocked" });
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  // The next two tests run code that bypasses sendOutbound, calls fetch
  // directly, and swallows the result. The miniflare outbound service still
  // records the attempt. Each test takes the record itself to prove it is
  // there; without that, the afterEach check in test/setup.ts fails the test.

  it("records a swallowed direct fetch from Worker handler code", async () => {
    const leakyHandler = {
      async fetch(): Promise<Response> {
        try {
          await fetch("https://example.com/leak", { method: "POST", body: "synthetic" });
        } catch {
          // Swallowed on purpose.
        }
        return new Response("ok");
      },
    };
    const res = await leakyHandler.fetch();
    expect(res.status).toBe(200);
    expect(await takeBlockedAttempts()).toEqual(["POST https://example.com/leak"]);
  });

  it("records a swallowed direct fetch from inside the Durable Object", async () => {
    const stub = env.RELAY_STORE.get(env.RELAY_STORE.idFromName("outbound-leak"));
    await runInDurableObject(stub, async () => {
      try {
        await fetch("https://example.com/from-durable-object");
      } catch {
        // Swallowed on purpose.
      }
    });
    expect(await takeBlockedAttempts()).toEqual(["GET https://example.com/from-durable-object"]);
  });
});
