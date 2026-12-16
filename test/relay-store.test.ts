import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RelayStore } from "../src/relay-store";

// Each test uses its own Durable Object instance so tests do not share rows.
function store(name: string) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(name));
}

describe("RelayStore (SQLite Durable Object)", () => {
  it("stores synthetic events and reads them back", async () => {
    const stub = store("round-trip");
    const first = await stub.record({
      id: "evt-synthetic-1",
      kind: "review.requested",
      payloadJson: JSON.stringify({ issue: "DEMO-1", note: "synthetic test data" }),
    });
    expect(first).toEqual({ stored: true, duplicate: false });

    await stub.record({ id: "evt-synthetic-2", kind: "review.replied", payloadJson: "{\"ok\":true}" });

    const events = await stub.list();
    expect(events.map((e) => e.id)).toEqual(["evt-synthetic-1", "evt-synthetic-2"]);
    expect(JSON.parse(events[0]!.payloadJson)).toEqual({
      issue: "DEMO-1",
      note: "synthetic test data",
    });
    expect(await stub.count()).toBe(2);
  });

  it("treats a repeated event id as a duplicate", async () => {
    const stub = store("duplicate");
    const event = { id: "evt-dup", kind: "review.requested", payloadJson: "{\"n\":1}" };
    expect(await stub.record(event)).toEqual({ stored: true, duplicate: false });
    expect(await stub.record({ ...event, payloadJson: "{\"n\":2}" })).toEqual({
      stored: false,
      duplicate: true,
    });
    const events = await stub.list();
    expect(events).toHaveLength(1);
    expect(events[0]?.payloadJson).toBe("{\"n\":1}");
  });

  it("persists rows in the SQLite table", async () => {
    const stub = store("sqlite-table");
    await stub.record({ id: "evt-sql", kind: "review.requested", payloadJson: "null" });
    const rows = await runInDurableObject(stub, (instance: RelayStore, state) => {
      expect(instance).toBeInstanceOf(RelayStore);
      return state.storage.sql
        .exec<{ id: string; kind: string }>("SELECT id, kind FROM events")
        .toArray();
    });
    expect(rows).toEqual([{ id: "evt-sql", kind: "review.requested" }]);
  });
});
