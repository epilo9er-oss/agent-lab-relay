import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { OutboundBlockedError, sendOutbound } from "../src/outbound";
import { takeBlockedAttempts } from "./setup";

describe("outbound blocking", () => {
  it("sendOutbound refuses every request", async () => {
    await expect(sendOutbound("https://example.com/")).rejects.toBeInstanceOf(
      OutboundBlockedError,
    );
  });

  it("the notify route reports the request as blocked", async () => {
    const res = await exports.default.fetch("http://relay.test/mock/notify", { method: "POST" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ sent: false, error: "outbound_blocked" });
  });

  it("the notify route makes no network request", async () => {
    await exports.default.fetch("http://relay.test/mock/notify", { method: "POST" });
    expect(takeBlockedAttempts()).toEqual([]);
  });

  it("a direct fetch to a real host is refused and recorded", async () => {
    // Code that bypasses sendOutbound and calls fetch directly is refused by
    // the guard in test/setup.ts. Without the takeBlockedAttempts() call
    // below, the afterEach check would fail this test.
    await expect(fetch("https://example.com/")).rejects.toThrow(/blocked in tests/);
    expect(takeBlockedAttempts()).toEqual(["https://example.com/"]);
  });
});
