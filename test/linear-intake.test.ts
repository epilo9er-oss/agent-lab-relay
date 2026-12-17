import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { renderRequestComment, validateIntakeConfig, type IntakeConfig } from "../src/linear/config";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID, MOCK_OTHER_ALLOWED_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { RelayStore } from "../src/relay-store";

// All values below are synthetic. Nothing here reaches Linear or a reviewer.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_COMMENT_ID = "00000000-0000-4000-8000-000000000002";
const PATH = "http://relay.test/v1/linear/events";

type Body = Record<string, unknown>;
type Json = { outcome?: string; reason?: string; error?: string };

function commentEvent(overrides: { data?: Body; [key: string]: unknown } = {}, at = T0): Body {
  const { data, ...rest } = overrides;
  const dropData = "data" in overrides && data === undefined;
  const event: Body = {
    action: "create",
    type: "Comment",
    createdAt: new Date(at).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: at,
    url: "https://linear.invalid/issue/AGE-00#comment-1",
    data: {
      id: COMMENT_ID,
      issueId: MOCK_ISSUE_ID,
      body: renderRequestComment(REQUEST),
      userId: "00000000-0000-4000-8000-0000000000d1",
      ...data,
    },
    ...rest,
  };
  if (dropData) delete event.data;
  return event;
}

let storeCounter = 0;
function freshStore(label: string) {
  // DO storage is shared across tests in a run, so each test gets its own.
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`intake-${label}-${++storeCounter}`));
}
type Stub = ReturnType<typeof freshStore>;

interface DeliverOptions {
  store: IntakeStore;
  now?: number;
  deliveryId?: string;
  /** Raw body to send instead of JSON.stringify(event). */
  raw?: string | Uint8Array<ArrayBuffer>;
  /** Signature header value; defaults to a valid one, null omits it. */
  signature?: string | null;
  signWith?: string;
  config?: IntakeConfig;
  storeTimeoutMs?: number;
  method?: string;
}

async function deliver(event: Body | null, opts: DeliverOptions) {
  const raw = opts.raw ?? JSON.stringify(event);
  const signature =
    opts.signature === undefined
      ? await signLinearBody(typeof raw === "string" ? raw : raw.buffer, opts.signWith ?? CONFIG.signingSecret)
      : opts.signature;
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (signature !== null) headers.set("linear-signature", signature);
  if (opts.deliveryId !== "") headers.set("linear-delivery", opts.deliveryId ?? crypto.randomUUID());
  const method = opts.method ?? "POST";
  const res = await handleLinearEvent(
    new Request(PATH, { method, headers, body: method === "GET" ? undefined : raw }),
    {
      config: opts.config ?? CONFIG,
      store: opts.store,
      now: () => opts.now ?? T0,
      storeTimeoutMs: opts.storeTimeoutMs,
    },
  );
  return { status: res.status, body: (await res.json()) as Json };
}

/** A store whose next `failures` claims throw before writing anything. */
function failingStore(inner: Stub, failures = 1): IntakeStore {
  let left = failures;
  return {
    claim: (c) => (left-- > 0 ? Promise.reject(new Error("simulated storage failure")) : inner.claim(c)),
    recordReceipt: (r) => inner.recordReceipt(r),
  };
}

describe("normal path", () => {
  it("accepts the registered request comment and saves pending + reservation", async () => {
    const store = freshStore("normal");
    const res = await deliver(commentEvent(), { store, deliveryId: "dlv-1" });
    expect(res).toEqual({ status: 200, body: { outcome: "accepted" } });

    const snap = await store.intakeSnapshot();
    expect(snap.requests).toEqual([
      {
        requestId: REQUEST.requestId,
        issueId: MOCK_ISSUE_ID,
        commentId: COMMENT_ID,
        rootId: COMMENT_ID,
        status: "pending",
        firstDeliveryId: "dlv-1",
        createdAt: new Date(T0).toISOString(),
      },
    ]);
    expect(snap.reservations).toHaveLength(1);
    expect(snap.receipts.map((r) => r.outcome)).toEqual(["accepted"]);
  });

  it("serves the route through the Worker in local mock mode", async () => {
    // The Worker always opens the store by one fixed name. Point that name
    // at a store of this test's own so the outcome can be asserted exactly.
    const namespace = env.RELAY_STORE;
    const isolatedId = namespace.idFromName(`intake-worker-${crypto.randomUUID()}`);
    const isolated = {
      idFromName: () => isolatedId,
      get: (id: DurableObjectId) => namespace.get(id),
    } as unknown as Env["RELAY_STORE"];
    const raw = JSON.stringify(commentEvent({}, Date.now()));
    const req = new Request(PATH, {
      method: "POST",
      headers: { "linear-signature": await signLinearBody(raw, CONFIG.signingSecret), "linear-delivery": "dlv-w" },
      body: raw,
    }) as Parameters<typeof worker.fetch>[0];

    const res = await worker.fetch(req, { ...env, RELAY_STORE: isolated });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ outcome: "accepted" });
    const snap = await namespace.get(isolatedId).intakeSnapshot();
    expect(snap.requests.map((r) => r.commentId)).toEqual([COMMENT_ID]);
    expect(snap.reservations).toHaveLength(1);
  });

  it("answers within the 5 s budget even when storage hangs (503)", async () => {
    const hanging: IntakeStore = {
      claim: () => new Promise(() => {}),
      recordReceipt: () => new Promise(() => {}),
    };
    const started = Date.now();
    const res = await deliver(commentEvent(), { store: hanging, storeTimeoutMs: 50 });
    expect(res).toEqual({ status: 503, body: { error: "store_unavailable" } });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("signature (401)", () => {
  it.each([
    ["a missing header", { signature: null }],
    ["a wrong secret", { signWith: "another-fake-secret-value" }],
    ["a non-hex header", { signature: "z".repeat(64) }],
    ["a short header", { signature: "ab".repeat(16) }],
    ["an all-zero header", { signature: "0".repeat(64) }],
  ] as const)("rejects %s", async (_label, opts) => {
    const store = freshStore("sig");
    const res = await deliver(commentEvent(), { store, ...opts });
    expect(res).toEqual({ status: 401, body: { error: "invalid_signature" } });
    expect(await store.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
  });

  it("checks the raw bytes: same JSON with different spacing fails", async () => {
    const store = freshStore("sig-raw");
    const event = commentEvent();
    const signature = await signLinearBody(JSON.stringify(event), CONFIG.signingSecret);
    const res = await deliver(null, { store, raw: JSON.stringify(event, null, 2), signature });
    expect(res.status).toBe(401);
  });

  it("checks the signature before parsing: unsigned garbage is 401, not 400", async () => {
    const res = await deliver(null, { store: freshStore("sig-first"), raw: "not json", signature: "0".repeat(64) });
    expect(res.status).toBe(401);
  });

  it("never treats a signature line inside the comment body as authentication", async () => {
    const store = freshStore("body-sig");
    const body = `${renderRequestComment(REQUEST)}\nsignature=${"a".repeat(64)}`;
    const unsigned = await deliver(commentEvent({ data: { body } }), { store, signature: null });
    expect(unsigned.status).toBe(401);
    const signed = await deliver(commentEvent({ data: { body } }), { store });
    expect(signed).toEqual({ status: 200, body: { outcome: "held", reason: "request_mismatch" } });
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
  });
});

describe("webhookTimestamp window", () => {
  it.each([
    ["exactly 60,000 ms old", -60_000, 200],
    ["exactly 60,000 ms ahead", 60_000, 200],
    ["60,001 ms old", -60_001, 401],
    ["60,001 ms ahead", 60_001, 401],
  ])("%s -> %i", async (_label, offset, status) => {
    const store = freshStore("ts");
    const res = await deliver(commentEvent({}, T0 + offset), { store, now: T0 });
    expect(res.status).toBe(status);
    expect((await store.intakeSnapshot()).reservations).toHaveLength(status === 200 ? 1 : 0);
    if (status === 401) expect(res.body).toEqual({ error: "stale_timestamp" });
  });
});

describe("malformed deliveries (400)", () => {
  it.each([
    ["non-JSON body", "{not json"],
    ["a JSON array", "[]"],
    ["a JSON string", '"hello"'],
  ])("rejects %s", async (_label, raw) => {
    const res = await deliver(null, { store: freshStore("bad"), raw });
    expect(res.status).toBe(400);
  });

  it.each([
    ["missing webhookTimestamp", { webhookTimestamp: undefined }],
    ["string webhookTimestamp", { webhookTimestamp: String(T0) }],
    ["fractional webhookTimestamp", { webhookTimestamp: T0 + 0.5 }],
  ])("rejects %s", async (_label, overrides) => {
    const res = await deliver(commentEvent(overrides), { store: freshStore("bad-ts") });
    expect(res).toEqual({ status: 400, body: { error: "malformed_timestamp" } });
  });

  it("rejects a missing Linear-Delivery header", async () => {
    const store = freshStore("no-delivery");
    const res = await deliver(commentEvent(), { store, deliveryId: "" });
    expect(res).toEqual({ status: 400, body: { error: "malformed_delivery_id" } });
    expect(await store.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
  });

  it("answers other methods with 405", async () => {
    const res = await deliver(null, { store: freshStore("method"), method: "GET", raw: "" });
    expect(res.status).toBe(405);
  });
});

describe("scope filter (200 without new work)", () => {
  const cases: [string, Body, "ignored" | "held", string][] = [
    ["another webhook source", { webhookId: "00000000-0000-4000-8000-0000000000b9" }, "ignored", "source_not_allowed"],
    ["a missing webhook source", { webhookId: undefined }, "held", "ambiguous_source"],
    ["another workspace", { organizationId: "00000000-0000-4000-8000-0000000000c9" }, "ignored", "organization_not_allowed"],
    ["a missing workspace", { organizationId: undefined }, "held", "ambiguous_organization"],
    ["an Issue event", { type: "Issue" }, "ignored", "not_comment"],
    ["a comment edit", { action: "update" }, "ignored", "not_create"],
    ["a comment delete", { action: "remove" }, "ignored", "not_create"],
    ["an issue outside scope", { data: { issueId: "00000000-0000-4000-8000-0000000000a9" } }, "ignored", "issue_not_allowed"],
    ["a reply", { data: { parentId: "00000000-0000-4000-8000-000000000009" } }, "ignored", "not_top_level"],
    ["a non-string parentId", { data: { parentId: 7 } }, "held", "ambiguous_comment"],
    ["a missing comment ID", { data: { id: undefined } }, "held", "ambiguous_comment"],
    ["a missing issue ID", { data: { issueId: undefined } }, "held", "ambiguous_comment"],
    ["a missing body", { data: { body: undefined } }, "held", "ambiguous_comment"],
    ["missing data", { data: undefined }, "held", "ambiguous_comment"],
    ["a general comment", { data: { body: "Looks good to me." } }, "ignored", "general_comment"],
    [
      "the header quoted inside a sentence",
      { data: { body: `Please see ${renderRequestComment(REQUEST)}` } },
      "ignored",
      "general_comment",
    ],
    ["an unregistered request ID", { data: { body: "[Agent Lab | review_request | R-9999-9999]\ntarget=Grok\nquestion=x" } }, "ignored", "unknown_request"],
    [
      "an inactive request",
      { data: { body: renderRequestComment(CONFIG.requests[1]!) } },
      "ignored",
      "request_inactive",
    ],
    ["the request on another allowed issue", { data: { issueId: MOCK_OTHER_ALLOWED_ISSUE_ID } }, "held", "issue_mismatch"],
    ["another target", { data: { body: renderRequestComment({ ...REQUEST, target: "OtherReviewer" }) } }, "held", "request_mismatch"],
    ["a changed question", { data: { body: renderRequestComment({ ...REQUEST, question: "Something else." }) } }, "held", "request_mismatch"],
    ["a trailing space", { data: { body: `${renderRequestComment(REQUEST)} ` } }, "held", "request_mismatch"],
    ["a trailing newline", { data: { body: `${renderRequestComment(REQUEST)}\n` } }, "held", "request_mismatch"],
    ["a second question line", { data: { body: `${renderRequestComment(REQUEST)}\nquestion=more` } }, "held", "request_mismatch"],
    ["lone CR line breaks", { data: { body: renderRequestComment(REQUEST).replace(/\n/g, "\r") } }, "ignored", "general_comment"],
  ];

  it.each(cases)("%s", async (_label, overrides, outcome, reason) => {
    const store = freshStore("scope");
    const res = await deliver(commentEvent(overrides as Body), { store, deliveryId: "dlv-scope" });
    expect(res).toEqual({ status: 200, body: { outcome, reason } });
    const snap = await store.intakeSnapshot();
    expect(snap.requests).toEqual([]);
    expect(snap.reservations).toEqual([]);
    expect(snap.receipts).toMatchObject([{ deliveryId: "dlv-scope", outcome, reason }]);
  });

  it("accepts CRLF line breaks after turning only CRLF into LF", async () => {
    const store = freshStore("crlf");
    const body = renderRequestComment(REQUEST).replace(/\n/g, "\r\n");
    const res = await deliver(commentEvent({ data: { body } }), { store });
    expect(res.body).toEqual({ outcome: "accepted" });
  });

  it("ignores a request after it expires and accepts it just before", async () => {
    const config = validateIntakeConfig({
      ...CONFIG,
      requests: [{ ...REQUEST, expiresAt: new Date(T0).toISOString() }],
    });
    const before = await deliver(commentEvent({}, T0 - 1), { store: freshStore("exp-before"), now: T0 - 1, config });
    expect(before.body).toEqual({ outcome: "accepted" });
    const at = await deliver(commentEvent({}, T0), { store: freshStore("exp-at"), now: T0, config });
    expect(at.body).toEqual({ outcome: "ignored", reason: "request_expired" });
  });
});

describe("one comment per request", () => {
  it("fixes the first matching comment; a second comment with the same ID is held", async () => {
    const store = freshStore("conflict");
    await deliver(commentEvent(), { store });
    const second = await deliver(commentEvent({ data: { id: OTHER_COMMENT_ID } }), { store });
    expect(second.body).toEqual({ outcome: "held", reason: "conflicting_comment" });
    const snap = await store.intakeSnapshot();
    expect(snap.requests.map((r) => [r.commentId, r.rootId])).toEqual([[COMMENT_ID, COMMENT_ID]]);
    expect(snap.reservations).toHaveLength(1);
  });

  it("saves one request and one reservation when three copies arrive at once", async () => {
    const store = freshStore("concurrent");
    const results = await Promise.all(
      ["dlv-a", "dlv-b", "dlv-c"].map((deliveryId) => deliver(commentEvent(), { store, deliveryId })),
    );
    expect(results.map((r) => r.body.outcome).sort()).toEqual(["accepted", "duplicate", "duplicate"]);
    const snap = await store.intakeSnapshot();
    expect(snap.requests).toHaveLength(1);
    expect(snap.reservations).toHaveLength(1);
  });

  it("lets only one of two different comments win when they arrive at once", async () => {
    const store = freshStore("race");
    const results = await Promise.all([
      deliver(commentEvent(), { store }),
      deliver(commentEvent({ data: { id: OTHER_COMMENT_ID } }), { store }),
    ]);
    expect(results.map((r) => r.body.outcome).sort()).toEqual(["accepted", "held"]);
    expect((await store.intakeSnapshot()).reservations).toHaveLength(1);
  });
});

describe("re-deliveries", () => {
  it("does not dispatch again when the same comment returns with a new delivery ID", async () => {
    const store = freshStore("redeliver");
    await deliver(commentEvent(), { store, deliveryId: "dlv-1" });
    const before = (await store.intakeSnapshot()).reservations;
    const again = await deliver(commentEvent({}, T0 + 3_600_000), {
      store,
      deliveryId: "dlv-2",
      now: T0 + 3_600_000,
    });
    expect(again).toEqual({ status: 200, body: { outcome: "duplicate" } });
    const snap = await store.intakeSnapshot();
    expect(snap.reservations).toEqual(before);
    expect(snap.receipts.map((r) => [r.deliveryId, r.outcome])).toEqual([
      ["dlv-1", "accepted"],
      ["dlv-2", "duplicate"],
    ]);
  });

  it("restores only a missing reservation for a pending request", async () => {
    const store = freshStore("restore");
    await deliver(commentEvent(), { store, deliveryId: "dlv-1" });
    // Simulate a save that kept the request but lost its reservation.
    await runInDurableObject(store, (instance: RelayStore, state) => {
      expect(instance).toBeInstanceOf(RelayStore);
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    const again = await deliver(commentEvent(), { store, deliveryId: "dlv-1" });
    expect(again.body).toEqual({ outcome: "accepted", reason: "reservation_restored" });
    const third = await deliver(commentEvent(), { store, deliveryId: "dlv-1" });
    expect(third.body).toEqual({ outcome: "duplicate" });
    const snap = await store.intakeSnapshot();
    expect(snap.requests).toHaveLength(1);
    expect(snap.reservations).toHaveLength(1);
  });

  it("does not restore a reservation once the request is no longer pending", async () => {
    const store = freshStore("not-pending");
    await deliver(commentEvent(), { store });
    await runInDurableObject(store, (_instance: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
      state.storage.sql.exec(`UPDATE intake_requests SET status = 'dispatching'`);
    });
    const again = await deliver(commentEvent(), { store });
    expect(again.body).toEqual({ outcome: "duplicate" });
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
  });

  it("records every attempt with the same delivery ID instead of skipping it", async () => {
    const store = freshStore("same-delivery");
    for (let i = 0; i < 3; i++) await deliver(commentEvent({ type: "Issue" }), { store, deliveryId: "dlv-same" });
    expect((await store.intakeSnapshot()).receipts).toHaveLength(3);
  });
});

/**
 * Design v0.1.0 section 5, "save failure then retry": the first save fails
 * with 503, and Linear retries 61 s later. Each row is an independent test.
 * "Mock dispatch" is the number of saved dispatch reservations; nothing is
 * actually sent.
 */
describe("save failure, then a retry 61 s later", () => {
  const LATER = T0 + 61_000;
  const rows = [
    { label: "old timestamp, same delivery ID", refresh: false, newId: false, status: 401, dispatches: 0 },
    { label: "old timestamp, new delivery ID", refresh: false, newId: true, status: 401, dispatches: 0 },
    { label: "refreshed timestamp, same delivery ID", refresh: true, newId: false, status: 200, dispatches: 1 },
    { label: "refreshed timestamp, new delivery ID", refresh: true, newId: true, status: 200, dispatches: 1 },
  ];

  it.each(rows)("$label -> $status, mock dispatch $dispatches", async ({ refresh, newId, status, dispatches }) => {
    const inner = freshStore("retry");
    const store = failingStore(inner, 1);

    const first = await deliver(commentEvent({}, T0), { store, deliveryId: "dlv-first", now: T0 });
    expect(first).toEqual({ status: 503, body: { error: "store_unavailable" } });
    expect(await inner.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });

    // A refreshed timestamp changes the body, so it is signed again.
    const retry = await deliver(commentEvent({}, refresh ? LATER : T0), {
      store,
      deliveryId: newId ? "dlv-retry" : "dlv-first",
      now: LATER,
    });
    expect(retry.status).toBe(status);
    const snap = await inner.intakeSnapshot();
    expect(snap.reservations).toHaveLength(dispatches);
    expect(snap.requests).toHaveLength(dispatches);

    // A further copy of the accepted retry still dispatches only once.
    if (status === 200) {
      const extra = await deliver(commentEvent({}, LATER), { store, deliveryId: "dlv-extra", now: LATER });
      expect(extra.body).toEqual({ outcome: "duplicate" });
      expect((await inner.intakeSnapshot()).reservations).toHaveLength(1);
    }
  });

  it("returns 503 when recording an ignored event fails", async () => {
    const broken: IntakeStore = {
      claim: () => Promise.reject(new Error("simulated")),
      recordReceipt: () => Promise.reject(new Error("simulated")),
    };
    const res = await deliver(commentEvent({ type: "Issue" }), { store: broken });
    expect(res.status).toBe(503);
  });
});

describe("review follow-ups: parent ID handling", () => {
  // Each starts from an otherwise valid registered request comment.
  const P = "00000000-0000-4000-8000-000000000009";
  const cases: { label: string; data: Body; outcome: string; reason?: string }[] = [
    { label: "parentId missing", data: {}, outcome: "accepted" },
    { label: "parentId null", data: { parentId: null }, outcome: "accepted" },
    { label: "parentId empty string", data: { parentId: "" }, outcome: "held", reason: "ambiguous_comment" },
    { label: "parentId wrong type", data: { parentId: 7 }, outcome: "held", reason: "ambiguous_comment" },
    { label: "parentId missing, parent object set", data: { parent: { id: P } }, outcome: "held", reason: "ambiguous_comment" },
    { label: "parentId null, parent object set", data: { parentId: null, parent: { id: P } }, outcome: "held", reason: "ambiguous_comment" },
    { label: "valid parentId (reply)", data: { parentId: P }, outcome: "ignored", reason: "not_top_level" },
    { label: "valid parentId + parent object", data: { parentId: P, parent: { id: P } }, outcome: "ignored", reason: "not_top_level" },
  ];

  it.each(cases)("$label -> $outcome", async ({ data, outcome, reason }) => {
    const store = freshStore("parent");
    const res = await deliver(commentEvent({ data }), { store });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(reason ? { outcome, reason } : { outcome });
    const snap = await store.intakeSnapshot();
    expect(snap.reservations).toHaveLength(outcome === "accepted" ? 1 : 0);
    expect(snap.requests).toHaveLength(outcome === "accepted" ? 1 : 0);
  });
});

describe("review follow-ups: malformed headers and bytes", () => {
  it("rejects a Linear-Delivery value over 200 characters with 400 and saves nothing", async () => {
    const store = freshStore("long-delivery");
    const res = await deliver(commentEvent(), { store, deliveryId: "d".repeat(201) });
    expect(res).toEqual({ status: 400, body: { error: "malformed_delivery_id" } });
    expect(await store.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
  });

  it("accepts a Linear-Delivery value of exactly 200 characters", async () => {
    const res = await deliver(commentEvent(), { store: freshStore("max-delivery"), deliveryId: "d".repeat(200) });
    expect(res).toEqual({ status: 200, body: { outcome: "accepted" } });
  });

  it("rejects invalid UTF-8 bytes with a valid signature with 400 and saves nothing", async () => {
    const store = freshStore("bad-utf8");
    const valid = new TextEncoder().encode(JSON.stringify(commentEvent()));
    const bytes = new Uint8Array(valid.length + 1);
    bytes.set(valid.subarray(0, valid.length - 1));
    // 0xFF never appears in UTF-8; place it inside the JSON object.
    bytes[valid.length - 1] = 0xff;
    bytes[valid.length] = valid[valid.length - 1]!;
    const res = await deliver(null, { store, raw: bytes });
    expect(res).toEqual({ status: 400, body: { error: "malformed_body" } });
    expect(await store.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
  });
});

describe("review follow-ups: re-delivery after expiry", () => {
  it("ignores an accepted comment re-sent after expiry and adds no work", async () => {
    const expiresAt = T0 + 10 * 60_000;
    const config = validateIntakeConfig({
      ...CONFIG,
      requests: [{ ...REQUEST, expiresAt: new Date(expiresAt).toISOString() }],
    });
    const store = freshStore("expired-redeliver");
    const first = await deliver(commentEvent({}, T0), { store, now: T0, config, deliveryId: "dlv-1" });
    expect(first.body).toEqual({ outcome: "accepted" });
    const before = await store.intakeSnapshot();

    const later = expiresAt + 1;
    const again = await deliver(commentEvent({}, later), { store, now: later, config, deliveryId: "dlv-2" });
    expect(again).toEqual({ status: 200, body: { outcome: "ignored", reason: "request_expired" } });

    const after = await store.intakeSnapshot();
    expect(after.requests).toEqual(before.requests);
    expect(after.reservations).toEqual(before.reservations);
    expect(after.receipts.map((r) => [r.deliveryId, r.outcome, r.reason])).toEqual([
      ["dlv-1", "accepted", null],
      ["dlv-2", "ignored", "request_expired"],
    ]);
  });
});

describe("route gating outside local mock mode", () => {
  it.each([undefined, "production", ""])("POST /v1/linear/events is 404 when RELAY_MODE is %s", async (mode) => {
    const untouchable = new Proxy({}, {
      get(_t, prop) {
        throw new Error(`RELAY_STORE.${String(prop)} used outside local mock mode`);
      },
    }) as Env["RELAY_STORE"];
    const req = new Request(PATH, { method: "POST", body: "{}" }) as Parameters<typeof worker.fetch>[0];
    const res = await worker.fetch(req, { ...env, RELAY_MODE: mode, RELAY_STORE: untouchable } as unknown as Env);
    expect(res.status).toBe(404);
  });
});

describe("intake config validation", () => {
  it.each([
    ["a multi-line question", { question: "line one\nline two" }],
    ["a bad request ID", { requestId: "R-1" }],
    ["an issue outside the allowed list", { issueId: "00000000-0000-4000-8000-0000000000a9" }],
    ["an invalid expiry", { expiresAt: "soon" }],
  ])("rejects %s", (_label, change) => {
    expect(() => validateIntakeConfig({ ...CONFIG, requests: [{ ...REQUEST, ...change }] })).toThrow(
      /Invalid intake config/,
    );
  });
});
