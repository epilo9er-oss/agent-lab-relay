import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { renderRequestComment } from "../src/linear/config";
import { loadFieldIntakeConfig } from "../src/linear/field-config";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { compareText, describeDelivery, MAX_KEYS } from "../src/linear/observe";
import { signLinearBody } from "../src/linear/signature";
import { RelayStore } from "../src/relay-store";
import wranglerText from "../wrangler.jsonc?raw";
import { takeBlockedAttempts } from "./setup";

// AGE-31 field-observe mode. Every value below is synthetic: the secret is
// not a credential and the IDs exist in no Linear workspace.
const SECRET = "fake-field-secret-for-age31-tests-only";
const WEBHOOK_ID = "00000000-0000-4000-8000-0000000031b1";
const ORG_ID = "00000000-0000-4000-8000-0000000031c1";
const ISSUE_ID = "00000000-0000-4000-8000-0000000031a1";
const QUESTION = "Field observe synthetic question, do not send.";
const REQUEST = {
  requestId: "R-0031-0001",
  issueId: ISSUE_ID,
  target: "Grok",
  question: QUESTION,
  expiresAt: "2099-12-31T23:59:00+09:00",
  active: true,
};
const SCOPE = { webhookId: WEBHOOK_ID, organizationId: ORG_ID, allowedIssueIds: [ISSUE_ID], requests: [REQUEST] };
const SCOPE_JSON = JSON.stringify(SCOPE);
const BASE = "http://relay.test";
const PATH = `${BASE}/v1/linear/events`;

type Incoming = Parameters<typeof worker.fetch>[0];
type Body = Record<string, unknown>;
type Json = { outcome?: string; reason?: string; error?: string };

const untouchable = new Proxy(
  {},
  {
    get(_t, prop) {
      throw new Error(`RELAY_STORE.${String(prop)} opened`);
    },
  },
) as Env["RELAY_STORE"];

/** A namespace whose fixed-name lookup lands on a store of the test's own. */
function isolatedNamespace(label: string) {
  const namespace = env.RELAY_STORE;
  const id = namespace.idFromName(`age31-${label}-${crypto.randomUUID()}`);
  const ns = { idFromName: () => id, get: (i: DurableObjectId) => namespace.get(i) } as unknown as Env["RELAY_STORE"];
  return { ns, stub: namespace.get(id) };
}

function fieldEnv(overrides: Partial<Record<string, unknown>> = {}): Env {
  return {
    ...env,
    RELAY_MODE: "field-observe",
    RELAY_DISPATCH: "off",
    LINEAR_WEBHOOK_SECRET: SECRET,
    RELAY_INTAKE_SCOPE: SCOPE_JSON,
    ...overrides,
  } as unknown as Env;
}

function commentEvent(data: Body = {}, at = Date.now(), extra: Body = {}): Body {
  const createdAt = new Date(at).toISOString();
  return {
    action: "create",
    type: "Comment",
    createdAt,
    organizationId: ORG_ID,
    webhookId: WEBHOOK_ID,
    webhookTimestamp: at,
    url: "https://linear.invalid/issue/AGE-00#comment-31",
    data: {
      id: `00000000-0000-4000-8000-${crypto.randomUUID().slice(-12)}`,
      issueId: ISSUE_ID,
      body: renderRequestComment(REQUEST),
      createdAt,
      userId: "00000000-0000-4000-8000-0000000031d1",
      ...data,
    },
    ...extra,
  };
}

async function signedRequest(event: Body, opts: { secret?: string; deliveryId?: string; headers?: Record<string, string> } = {}) {
  const raw = JSON.stringify(event);
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "linear-signature": await signLinearBody(raw, opts.secret ?? SECRET),
    "linear-delivery": opts.deliveryId ?? crypto.randomUUID(),
    "linear-event": "Comment",
    "linear-timestamp": String(event.webhookTimestamp),
    ...opts.headers,
  });
  return new Request(PATH, { method: "POST", headers, body: raw }) as Incoming;
}

async function send(req: Incoming, e: Env) {
  const res = await worker.fetch(req, e);
  return { status: res.status, body: (await res.json()) as Json };
}

/** Every value in every table of a store, as one string. */
async function dumpStore(stub: DurableObjectStub<RelayStore>): Promise<string> {
  return runInDurableObject(stub, (_i: RelayStore, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`)
      .toArray()
      .map((t) => t.name);
    return JSON.stringify(tables.map((t) => [t, state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()]));
  });
}

// ---------------------------------------------------------------------------
// 1. Routes in field-observe mode
// ---------------------------------------------------------------------------

describe("field-observe routes", () => {
  it("reports the mode on /health", async () => {
    const res = await worker.fetch(new Request(`${BASE}/health`) as Incoming, fieldEnv({ RELAY_STORE: untouchable }));
    expect(await res.json()).toEqual({ ok: true, mode: "field-observe" });
  });

  it.each([
    ["POST /mock/events", () => new Request(`${BASE}/mock/events`, { method: "POST", body: JSON.stringify({ id: "x", kind: "k" }) })],
    ["GET /mock/events", () => new Request(`${BASE}/mock/events`)],
    ["POST /mock/notify", () => new Request(`${BASE}/mock/notify`, { method: "POST" })],
    ["GET /v1/muse/signal", () => new Request(`${BASE}/v1/muse/signal`)],
    ["GET /unknown", () => new Request(`${BASE}/unknown`)],
  ])("%s is 404 and opens no store", async (_label, make) => {
    const res = await worker.fetch(make() as Incoming, fieldEnv({ RELAY_STORE: untouchable }));
    expect(res.status).toBe(404);
    expect(await takeBlockedAttempts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Fail closed
// ---------------------------------------------------------------------------

describe("fail closed when a Secret is missing or invalid", () => {
  const badSecrets: [string, Partial<Record<string, unknown>>][] = [
    ["no signing secret", { LINEAR_WEBHOOK_SECRET: undefined }],
    ["an empty signing secret", { LINEAR_WEBHOOK_SECRET: "" }],
    ["a short signing secret", { LINEAR_WEBHOOK_SECRET: "short" }],
    ["no scope", { RELAY_INTAKE_SCOPE: undefined }],
    ["an empty scope", { RELAY_INTAKE_SCOPE: "" }],
    ["a scope that is not JSON", { RELAY_INTAKE_SCOPE: "{webhookId:" }],
    ["a scope that is an array", { RELAY_INTAKE_SCOPE: "[]" }],
    ["a scope with an extra key", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, signingSecret: SECRET }) }],
    ["a scope without requests", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, requests: [] }) }],
    ["a scope without allowed issues", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, allowedIssueIds: [] }) }],
    ["a numeric webhookId", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, webhookId: 31 }) }],
    ["a request on an issue that is not allowed", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, requests: [{ ...REQUEST, issueId: "other" }] }) }],
    ["a request with active as a string", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, requests: [{ ...REQUEST, active: "true" }] }) }],
    ["an expiry without a time zone", { RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, requests: [{ ...REQUEST, expiresAt: "2099-12-31T23:59:00" }] }) }],
    ["the mock fixture secret", { LINEAR_WEBHOOK_SECRET: MOCK_INTAKE_CONFIG.signingSecret }],
    [
      "the mock fixture scope",
      {
        RELAY_INTAKE_SCOPE: JSON.stringify({
          webhookId: MOCK_INTAKE_CONFIG.webhookId,
          organizationId: MOCK_INTAKE_CONFIG.organizationId,
          allowedIssueIds: MOCK_INTAKE_CONFIG.allowedIssueIds,
          requests: MOCK_INTAKE_CONFIG.requests,
        }),
      },
    ],
  ];

  it.each(badSecrets)("answers 503 with %s, before reading the body or opening storage", async (_label, overrides) => {
    const req = await signedRequest(commentEvent());
    const res = await worker.fetch(req, fieldEnv({ ...overrides, RELAY_STORE: untouchable }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "intake_not_configured" });
    expect(req.bodyUsed).toBe(false);
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it("never names a Secret value in its problem list", () => {
    const result = loadFieldIntakeConfig({
      LINEAR_WEBHOOK_SECRET: "tiny",
      RELAY_INTAKE_SCOPE: JSON.stringify({ ...SCOPE, webhookId: "", requests: [{ ...REQUEST, expiresAt: "soon" }] }),
    });
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    for (const value of ["tiny", ORG_ID, ISSUE_ID, QUESTION]) expect(text).not.toContain(value);
  });

  it("loads a valid scope exactly as registered", () => {
    const result = loadFieldIntakeConfig({ LINEAR_WEBHOOK_SECRET: SECRET, RELAY_INTAKE_SCOPE: SCOPE_JSON });
    expect(result).toEqual({ ok: true, config: { signingSecret: SECRET, ...SCOPE } });
  });

  it("does not accept a delivery signed with the mock fixture secret", async () => {
    const { ns, stub } = isolatedNamespace("mock-signed");
    const res = await send(await signedRequest(commentEvent(), { secret: MOCK_INTAKE_CONFIG.signingSecret }), fieldEnv({ RELAY_STORE: ns }));
    expect(res).toEqual({ status: 401, body: { error: "invalid_signature" } });
    expect(await stub.observationRows()).toEqual([]);
  });

  it("ignores a mock fixture request comment signed with the field secret", async () => {
    const { ns, stub } = isolatedNamespace("mock-scope");
    const event = commentEvent(
      { issueId: MOCK_ISSUE_ID, body: renderRequestComment(MOCK_INTAKE_CONFIG.requests[0]!) },
      Date.now(),
      { webhookId: MOCK_INTAKE_CONFIG.webhookId },
    );
    const res = await send(await signedRequest(event), fieldEnv({ RELAY_STORE: ns }));
    expect(res).toEqual({ status: 200, body: { outcome: "ignored", reason: "source_not_allowed" } });
    expect((await stub.intakeSnapshot()).requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Intake and observation
// ---------------------------------------------------------------------------

describe("field-observe intake and observation", () => {
  it("accepts the registered comment and records metadata only", async () => {
    const { ns, stub } = isolatedNamespace("accept");
    const at = Date.now();
    const event = commentEvent({}, at);
    const res = await send(await signedRequest(event, { deliveryId: "dlv-31-accept" }), fieldEnv({ RELAY_STORE: ns }));
    expect(res).toEqual({ status: 200, body: { outcome: "accepted" } });

    const snap = await stub.intakeSnapshot();
    expect(snap.requests.map((r) => [r.requestId, r.status])).toEqual([["R-0031-0001", "pending"]]);

    const rows = await stub.observationRows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      delivery_id: "dlv-31-accept",
      linear_timestamp: at,
      webhook_timestamp: at,
      body_bytes: new TextEncoder().encode(JSON.stringify(event)).byteLength,
      linear_event: "Comment",
      top_keys: JSON.stringify(["action", "createdAt", "data", "organizationId", "type", "url", "webhookId", "webhookTimestamp"]),
      data_keys: JSON.stringify(["body", "createdAt", "id", "issueId", "userId"]),
      created_at_match: 1,
      created_at_fraction_digits: 3,
      data_created_at_fraction_digits: 3,
      crlf_count: 0,
      compared_request_id: "R-0031-0001",
      comment_match: 1,
      first_mismatch_at: null,
      expected_around: null,
      actual_around: null,
      status: 200,
      outcome: "accepted",
      reason: null,
    });
    expect(row.processing_ms as number).toBeGreaterThanOrEqual(0);
    expect(row.body_lag_ms as number).toBeGreaterThanOrEqual(0);
    expect(row.header_lag_ms).toBe(row.body_lag_ms);

    // No comment text, question, secret, or scope anywhere in storage.
    const dump = await dumpStore(stub);
    for (const value of [QUESTION, SECRET, "review_request", ORG_ID, WEBHOOK_ID, "linear.invalid"]) {
      expect(dump).not.toContain(value);
    }
  });

  it("holds a comment that differs from the registration and records where, as code points", async () => {
    const { ns, stub } = isolatedNamespace("mismatch");
    // An editor turned the space after "question=Field" into a no-break space.
    const expected = renderRequestComment(REQUEST);
    const at = expected.indexOf("Field observe") + "Field".length;
    const body = `${expected.slice(0, at)}\u00a0${expected.slice(at + 1)}`;
    const res = await send(await signedRequest(commentEvent({ body })), fieldEnv({ RELAY_STORE: ns }));
    expect(res).toEqual({ status: 200, body: { outcome: "held", reason: "request_mismatch" } });

    const [row] = await stub.observationRows();
    expect(row).toMatchObject({
      compared_request_id: "R-0031-0001",
      comment_match: 0,
      first_mismatch_at: at,
      // Three code points on each side of the difference: "eld" + it + "obs".
      expected_around: "U+0065 U+006C U+0064 U+0020 U+006F U+0062 U+0073",
      actual_around: "U+0065 U+006C U+0064 U+00A0 U+006F U+0062 U+0073",
    });
    expect(row!.expected_around).toBe(compareText(expected, body)!.expectedAround);
    expect(await dumpStore(stub)).not.toContain(QUESTION);
  });

  it("accepts CRLF line ends and counts them", async () => {
    const { ns, stub } = isolatedNamespace("crlf");
    const body = renderRequestComment(REQUEST).replace(/\n/g, "\r\n");
    const res = await send(await signedRequest(commentEvent({ body })), fieldEnv({ RELAY_STORE: ns }));
    expect(res.body).toEqual({ outcome: "accepted" });
    expect(await stub.observationRows()).toMatchObject([{ crlf_count: 2, comment_match: 1 }]);
  });

  it("observes an unrelated comment without comparing it", async () => {
    const { ns, stub } = isolatedNamespace("general");
    const res = await send(
      await signedRequest(commentEvent({ body: "An everyday comment.", createdAt: "2026-12-17T00:00:00Z" }), {
        headers: { "linear-timestamp": "not-a-number" },
      }),
      fieldEnv({ RELAY_STORE: ns }),
    );
    expect(res.body).toEqual({ outcome: "ignored", reason: "general_comment" });
    expect(await stub.observationRows()).toMatchObject([
      {
        compared_request_id: null,
        comment_match: null,
        linear_timestamp: null,
        header_lag_ms: null,
        created_at_match: 0,
        data_created_at_fraction_digits: 0,
        outcome: "ignored",
        reason: "general_comment",
      },
    ]);
    expect(await dumpStore(stub)).not.toContain("everyday");
  });

  it.each([
    ["a bad signature", async (e: Body) => signedRequest(e, { secret: "another-fake-secret-1234567890" }), 401],
    ["a stale timestamp", async () => signedRequest(commentEvent({}, Date.now() - 120_000)), 401],
    ["a missing delivery ID", async (e: Body) => signedRequest(e, { deliveryId: "" }), 400],
  ])("stores nothing for %s", async (_label, make, status) => {
    const { ns, stub } = isolatedNamespace("refused");
    const req = await make(commentEvent());
    if (_label === "a missing delivery ID") req.headers.delete("linear-delivery");
    const res = await worker.fetch(req, fieldEnv({ RELAY_STORE: ns }));
    expect(res.status).toBe(status);
    expect(await stub.observationRows()).toEqual([]);
    expect(await stub.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
  });

  it("keeps the answer when writing the observation fails or hangs", async () => {
    const { stub } = isolatedNamespace("observe-fail");
    const config = loadFieldIntakeConfig({ LINEAR_WEBHOOK_SECRET: SECRET, RELAY_INTAKE_SCOPE: SCOPE_JSON });
    if (!config.ok) throw new Error("fixture scope invalid");
    const store: IntakeStore = {
      claim: (c) => stub.claim(c),
      recordReceipt: (r) => stub.recordReceipt(r),
      submitResult: (r) => stub.submitResult(r),
    };
    const failing = await handleLinearEvent(await signedRequest(commentEvent()), {
      config: config.config,
      store,
      now: Date.now,
      observe: () => Promise.reject(new Error("simulated observation failure")),
    });
    expect(await failing.json()).toEqual({ outcome: "accepted" });

    const hanging = await handleLinearEvent(await signedRequest(commentEvent({ body: "hello" })), {
      config: config.config,
      store,
      now: Date.now,
      observe: () => new Promise(() => {}),
    });
    expect(await hanging.json()).toEqual({ outcome: "ignored", reason: "general_comment" });
  });

  it("caps key names", () => {
    const keys = Object.fromEntries(Array.from({ length: MAX_KEYS + 20 }, (_, i) => [`k${String(i).padStart(3, "0")}${"x".repeat(80)}`, i]));
    const obs = describeDelivery(
      { deliveryId: "d", receivedAt: "t", now: 1, bodyBytes: 1, headers: new Headers(), event: { webhookTimestamp: 1, ...keys } },
      MOCK_INTAKE_CONFIG,
      { status: 200, outcome: "ignored", reason: null },
      0,
    );
    expect(obs.topKeys).toHaveLength(MAX_KEYS);
    expect(obs.topKeys.every((k) => k.length <= 64)).toBe(true);
    expect(obs.dataKeys).toBeNull();
  });

  it("compares by code point, so a surrogate pair counts once", () => {
    expect(compareText("ab😀c", "ab😀d")).toEqual({
      at: 3,
      expectedAround: "U+0061 U+0062 U+1F600 U+0063",
      actualAround: "U+0061 U+0062 U+1F600 U+0064",
    });
    expect(compareText("same", "same")).toBeNull();
    expect(compareText("abc", "ab")).toMatchObject({ at: 2, actualAround: "U+0061 U+0062" });
  });
});

// ---------------------------------------------------------------------------
// 4. Nothing is sent
// ---------------------------------------------------------------------------

describe("field-observe sends nothing", () => {
  it("an accepted request stays pending: no alarm, no attempt, no mock send, no outbound", async () => {
    const { ns, stub } = isolatedNamespace("no-send");
    const res = await send(await signedRequest(commentEvent()), fieldEnv({ RELAY_STORE: ns }));
    expect(res.body).toEqual({ outcome: "accepted" });

    await runInDurableObject(stub, async (inst: RelayStore, state) => {
      // The deployed object runs with field-observe; even RELAY_DISPATCH=mock
      // must not turn sending on outside local mock mode.
      (inst as unknown as { env: Env }).env = { ...env, RELAY_MODE: "field-observe", RELAY_DISPATCH: "mock" } as unknown as Env;
      expect(await state.storage.getAlarm()).toBeNull();
      await inst.alarm();
      await inst.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    const dispatch = await stub.dispatchSnapshot();
    expect(dispatch.requests.map((r) => r.status)).toEqual(["pending"]);
    expect(dispatch.attempts).toEqual([]);
    expect(dispatch.mockSends).toEqual([]);
    expect(dispatch.seq).toBe(0);
    expect(await takeBlockedAttempts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Deploy configuration
// ---------------------------------------------------------------------------

describe("wrangler.jsonc", () => {
  // Strip // comments (no string value in the file contains "//" except the
  // $schema path, which has none) and trailing commas, then parse.
  const config = JSON.parse(
    wranglerText
      .split("\n")
      .map((line) => line.replace(/^\s*\/\/.*$/, ""))
      .join("\n")
      .replace(/,(\s*[}\]])/g, "$1"),
  ) as Record<string, any>;

  it("keeps the top level (local mock) without any public address", () => {
    expect(config.vars.RELAY_MODE).toBe("local-mock");
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.routes).toBeUndefined();
    expect(config.route).toBeUndefined();
  });

  it("has exactly one deployable environment, test, in field-observe with sending off", () => {
    expect(Object.keys(config.env)).toEqual(["test"]);
    const t = config.env.test;
    expect(t.vars).toEqual({ RELAY_MODE: "field-observe", RELAY_DISPATCH: "off" });
    expect(t.workers_dev).toBe(true);
    expect(t.preview_urls).toBe(false);
    expect(t.durable_objects).toEqual({ bindings: [{ name: "RELAY_STORE", class_name: "RelayStore" }] });
    expect(t.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(t.routes).toBeUndefined();
    expect(JSON.stringify(t)).not.toContain("local-mock");
  });

  it("contains no account ID or Secret", () => {
    expect(JSON.stringify(config)).not.toMatch(/account_id/);
    expect(wranglerText).not.toMatch(/[0-9a-f]{32}/i);
    expect(JSON.stringify(config)).not.toMatch(/LINEAR_WEBHOOK_SECRET|RELAY_INTAKE_SCOPE/);
  });
});
