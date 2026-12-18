import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIELD_GROK_MODE, loadFieldGrokSetup } from "../src/bots/grok-field";
import { createFetchTransport } from "../src/bots/http";
import { MOCK_GROK_CONNECTION } from "../src/bots/mock-grok";
import { DEFAULT_SEND_TIMEOUT_MS, OBSERVATION_WINDOW_MS } from "../src/dispatch";
import worker from "../src/index";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import { MOCK_INTAKE_CONFIG } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { OutboundBlockedError } from "../src/outbound";
import { RelayStore } from "../src/relay-store";
import wranglerText from "../wrangler.jsonc?raw";
import { takeBlockedAttempts } from "./setup";

// AGE-32: the Grok-only send test mode (field-grok).
//
// Every value below is synthetic. The Grok URL uses the reserved `.invalid`
// domain, the key is not a credential, and no test reaches the network:
// the Grok call goes to a stub `fetch` installed on the Durable Object
// instance, and test/setup.ts fails any test whose code reaches the real
// network boundary.

const SECRET = "fake-grok-field-secret-for-age32-tests";
const WEBHOOK_ID = "00000000-0000-4000-8000-0000000032b1";
const ORG_ID = "00000000-0000-4000-8000-0000000032c1";
const ISSUE_ID = "00000000-0000-4000-8000-0000000032a1";
const OTHER_ISSUE_ID = "00000000-0000-4000-8000-0000000032a2";
const QUESTION = "Synthetic AGE-32 question, never sent anywhere.";
const GROK_URL = "https://age32-grok-routine.invalid/v1/webhook/synthetic";
const GROK_KEY = "fake-age32-grok-bearer-key-not-a-credential";
const BASE = "http://relay.test";
const PATH = `${BASE}/v1/linear/events`;
const RESULT_TEXT = "Synthetic AGE-32 review text.";
const ALLOWED_FIELDS = ["comment_id", "expires_at", "issue", "kind", "request_id", "thread_root_id", "v"];

function request(overrides: Partial<RegisteredRequest> = {}): RegisteredRequest {
  return {
    requestId: "R-0032-0001",
    issueId: ISSUE_ID,
    target: "Grok",
    question: QUESTION,
    expiresAt: "2099-12-31T23:59:00+09:00",
    active: true,
    ...overrides,
  };
}

function scopeJson(req: RegisteredRequest = request(), allowed: string[] = [ISSUE_ID, OTHER_ISSUE_ID]): string {
  return JSON.stringify({ webhookId: WEBHOOK_ID, organizationId: ORG_ID, allowedIssueIds: allowed, requests: [req] });
}

type Incoming = Parameters<typeof worker.fetch>[0];
type Body = Record<string, unknown>;
type Json = { outcome?: string; reason?: string; error?: string; ok?: boolean; mode?: string };

/** Variables and Secrets of a field-grok deployment with sending switched on. */
function grokEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    RELAY_MODE: FIELD_GROK_MODE,
    RELAY_DISPATCH: "grok",
    LINEAR_WEBHOOK_SECRET: SECRET,
    RELAY_INTAKE_SCOPE: scopeJson(),
    GROK_WEBHOOK_URL: GROK_URL,
    GROK_WEBHOOK_KEY: GROK_KEY,
    ...overrides,
  } as unknown as Env;
}

/** A namespace whose fixed-name lookup lands on a store of the test's own. */
function isolated(label: string) {
  const namespace = env.RELAY_STORE;
  const id = namespace.idFromName(`age32-${label}-${crypto.randomUUID()}`);
  const ns = { idFromName: () => id, get: (i: DurableObjectId) => namespace.get(i) } as unknown as Env["RELAY_STORE"];
  return { ns, stub: namespace.get(id) };
}

const newId = () => `00000000-0000-4000-8000-${crypto.randomUUID().slice(-12)}`;

function commentEvent(data: Body, at: number): Body {
  const createdAt = new Date(at).toISOString();
  return {
    action: "create",
    type: "Comment",
    createdAt,
    organizationId: ORG_ID,
    webhookId: WEBHOOK_ID,
    webhookTimestamp: at,
    data: { issueId: ISSUE_ID, createdAt, ...data },
  };
}

function resultBody(commentId: string, requestId = "R-0032-0001"): string {
  return [
    `[Grok Bot | 공동 COO | 검토 결과 · 요청 ${requestId}]`,
    `요청 ID: ${requestId}`,
    `원댓글 ID: ${commentId}`,
    "상태: 완료",
    `검토 결과: ${RESULT_TEXT}`,
  ].join("\n");
}

async function post(e: Env, event: Body, deliveryId: string = crypto.randomUUID()) {
  const raw = JSON.stringify(event);
  const req = new Request(PATH, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "linear-signature": await signLinearBody(raw, SECRET),
      "linear-delivery": deliveryId,
      "linear-event": "Comment",
      "linear-timestamp": String(event.webhookTimestamp),
    },
    body: raw,
  }) as Incoming;
  const res = await worker.fetch(req, e);
  return { status: res.status, body: (await res.json()) as Json };
}

interface Call {
  url: string;
  method: string;
  redirect: string | undefined;
  hasSignal: boolean;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Stub fetch installed on the instance; answers with `answer` and records each call. */
function installStub(inst: RelayStore, calls: Call[], answer: () => Promise<Response> = async () => new Response(null, { status: 200 })) {
  inst.grokFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return answer();
  }) as typeof fetch;
}

const internals = (inst: RelayStore) => inst as unknown as { env: Env };

/** Runs the real alarm handler with the given deployment env and stub fetch. */
async function runAlarm(
  stub: DurableObjectStub<RelayStore>,
  e: Env,
  calls: Call[],
  answer?: () => Promise<Response>,
): Promise<void> {
  await runInDurableObject(stub, async (inst: RelayStore) => {
    internals(inst).env = e;
    installStub(inst, calls, answer);
    await inst.alarm();
  });
}

async function cleanup(stub: DurableObjectStub<RelayStore>) {
  await runInDurableObject(stub, async (inst: RelayStore, state) => {
    await state.storage.deleteAlarm();
    internals(inst).env = env;
  });
}

async function requestRow(stub: DurableObjectStub<RelayStore>) {
  const snap = await stub.dispatchSnapshot();
  return { request: snap.requests[0], attempts: snap.attempts, seq: snap.seq, results: snap.results };
}

async function dumpStore(stub: DurableObjectStub<RelayStore>): Promise<string> {
  return runInDurableObject(stub, (_i: RelayStore, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`)
      .toArray()
      .map((t) => t.name);
    return JSON.stringify(tables.map((t) => [t, state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()]));
  });
}

/** Posts the approved request comment and returns its ID. */
async function postRequest(e: Env, at = Date.now(), commentId = newId(), body = renderRequestComment(request())) {
  const res = await post(e, commentEvent({ id: commentId, body }, at));
  return { commentId, res };
}

// ---------------------------------------------------------------------------
// 1. Switches: sending is on only when every one is set
// ---------------------------------------------------------------------------

describe("loadFieldGrokSetup: sending is off unless every switch is on", () => {
  const on = {
    RELAY_MODE: FIELD_GROK_MODE,
    RELAY_DISPATCH: "grok",
    LINEAR_WEBHOOK_SECRET: SECRET,
    RELAY_INTAKE_SCOPE: scopeJson(),
    GROK_WEBHOOK_URL: GROK_URL,
    GROK_WEBHOOK_KEY: GROK_KEY,
  };

  it("is on with field-grok, RELAY_DISPATCH=grok, a valid scope and a valid Grok connection", () => {
    expect(loadFieldGrokSetup(on).ok).toBe(true);
  });

  it.each([
    ["field-observe", { RELAY_MODE: "field-observe" }],
    ["local-mock", { RELAY_MODE: "local-mock" }],
    ["no mode", { RELAY_MODE: undefined }],
    ["mode with different case", { RELAY_MODE: "Field-Grok" }],
    ["RELAY_DISPATCH off", { RELAY_DISPATCH: "off" }],
    ["RELAY_DISPATCH mock", { RELAY_DISPATCH: "mock" }],
    ["RELAY_DISPATCH missing", { RELAY_DISPATCH: undefined }],
    ["RELAY_DISPATCH with different case", { RELAY_DISPATCH: "Grok" }],
    ["RELAY_DISPATCH with a space", { RELAY_DISPATCH: "grok " }],
  ])("is off for %s", (_name, override) => {
    const result = loadFieldGrokSetup({ ...on, ...override });
    expect(result).toEqual({ ok: false, state: "off", problems: [] });
  });

  it.each([
    ["no Grok URL", { GROK_WEBHOOK_URL: undefined }, "GROK_WEBHOOK_URL is missing"],
    ["no Grok key (emergency stop: key deleted)", { GROK_WEBHOOK_KEY: undefined }, "GROK_WEBHOOK_KEY is missing"],
    ["empty key", { GROK_WEBHOOK_KEY: "" }, "GROK_WEBHOOK_KEY is missing"],
    ["http URL", { GROK_WEBHOOK_URL: "http://age32-grok-routine.invalid/x" }, "url must use https"],
    ["URL with credentials", { GROK_WEBHOOK_URL: "https://user:pw@age32-grok-routine.invalid/x" }, "url must not contain credentials"],
    ["URL with a fragment", { GROK_WEBHOOK_URL: `${GROK_URL}#x` }, "url must not contain a fragment"],
    ["not a URL", { GROK_WEBHOOK_URL: "grok routine" }, "url is not a URL"],
    ["short key", { GROK_WEBHOOK_KEY: "short-key" }, "key is missing or too short"],
    ["key with a line break", { GROK_WEBHOOK_KEY: `${GROK_KEY}\n` }, "key must not contain whitespace"],
    ["the mock URL", { GROK_WEBHOOK_URL: MOCK_GROK_CONNECTION.url }, "reuses a value of the local mock"],
    ["the mock key", { GROK_WEBHOOK_KEY: MOCK_GROK_CONNECTION.bearerKey }, "reuses a value of the local mock"],
    ["no intake scope", { RELAY_INTAKE_SCOPE: undefined }, "RELAY_INTAKE_SCOPE is missing"],
    ["no signing secret", { LINEAR_WEBHOOK_SECRET: undefined }, "LINEAR_WEBHOOK_SECRET is missing"],
    ["broken scope", { RELAY_INTAKE_SCOPE: "{" }, "RELAY_INTAKE_SCOPE is not JSON"],
  ])("is misconfigured (off) with %s, naming the check but never a value", (_name, override, problem) => {
    const result = loadFieldGrokSetup({ ...on, ...override });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.state).toBe("misconfigured");
    expect(result.problems.join("; ")).toContain(problem);
    const text = JSON.stringify(result);
    for (const value of [GROK_KEY, GROK_URL, SECRET, QUESTION, MOCK_GROK_CONNECTION.bearerKey]) {
      expect(text).not.toContain(value);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The real transport is bound to one URL
// ---------------------------------------------------------------------------

describe("createFetchTransport", () => {
  it("calls fetch only for its own URL, never follows redirects, and sets an abort timeout", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const transport = createFetchTransport(GROK_URL, (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status: 200 });
    }) as typeof fetch);
    const res = await transport(GROK_URL, { method: "POST", body: "{}", redirect: "follow" });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GROK_URL);
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["another host", "https://elsewhere.invalid/v1/webhook/synthetic"],
    ["another path", `${GROK_URL}/x`],
    ["a query added", `${GROK_URL}?to=elsewhere`],
  ])("refuses %s before calling fetch", async (_name, url) => {
    let called = 0;
    const transport = createFetchTransport(GROK_URL, (async () => {
      called++;
      return new Response(null, { status: 200 });
    }) as typeof fetch);
    await expect(transport(url, { method: "POST" })).rejects.toBeInstanceOf(OutboundBlockedError);
    expect(called).toBe(0);
  });

  it("aborts after a little more than the send timeout by default", async () => {
    let signal: AbortSignal | undefined;
    const transport = createFetchTransport(GROK_URL, (async (_i: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response(null, { status: 200 });
    }) as typeof fetch, 20);
    await transport(GROK_URL, { method: "POST" });
    expect(signal?.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(signal?.aborted).toBe(true);
    expect(DEFAULT_SEND_TIMEOUT_MS).toBe(10_000);
  });
});

// ---------------------------------------------------------------------------
// 3. Routes in field-grok mode
// ---------------------------------------------------------------------------

describe("field-grok routes", () => {
  it("reports the mode and keeps mock routes and the Muse sequence at 404", async () => {
    const { ns } = isolated("routes");
    const e = grokEnv({ RELAY_STORE: ns });
    const health = await worker.fetch(new Request(`${BASE}/health`) as Incoming, e);
    expect(await health.json()).toEqual({ ok: true, mode: "field-grok" });
    for (const [method, path] of [
      ["POST", "/mock/events"],
      ["GET", "/mock/events"],
      ["POST", "/mock/notify"],
      ["GET", "/v1/muse/signal"],
    ] as const) {
      const res = await worker.fetch(new Request(`${BASE}${path}`, { method }) as Incoming, e);
      expect(res.status).toBe(404);
    }
  });

  it("refuses every delivery with 503 when the intake scope is missing", async () => {
    const { ns } = isolated("noscope");
    const res = await post(grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: undefined }), commentEvent({ id: newId(), body: "x" }, Date.now()));
    expect(res).toEqual({ status: 503, body: { error: "intake_not_configured" } });
  });
});

// ---------------------------------------------------------------------------
// 4. One approved comment -> one Grok call -> one result -> sequence +1
// ---------------------------------------------------------------------------

describe("normal path: one approved comment starts Grok once and one result raises the sequence once", () => {
  it("sends the 7-field reference once with the Bearer key, confirms one result, and ignores duplicates and unrelated comments", async () => {
    const { ns, stub } = isolated("normal");
    const e = grokEnv({ RELAY_STORE: ns });
    const calls: Call[] = [];
    const t0 = Date.now();

    const { commentId, res } = await postRequest(e, t0);
    expect(res).toEqual({ status: 200, body: { outcome: "accepted" } });

    await runAlarm(stub, e, calls);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(GROK_URL);
    expect(call.method).toBe("POST");
    expect(call.redirect).toBe("manual");
    expect(call.hasSignal).toBe(true);
    expect(call.headers.authorization).toBe(`Bearer ${GROK_KEY}`);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(Object.keys(call.body).sort()).toEqual(ALLOWED_FIELDS);
    expect(call.body).toEqual({
      v: 1,
      kind: "review_request",
      request_id: "R-0032-0001",
      issue: ISSUE_ID,
      comment_id: commentId,
      thread_root_id: commentId,
      expires_at: new Date(request().expiresAt).toISOString(),
    });
    let row = await requestRow(stub);
    expect(row.request).toMatchObject({ status: "acknowledged", checkReason: null });
    expect(row.attempts).toHaveLength(1);
    expect(row.attempts[0]).toMatchObject({ outcome: "acknowledged", late: false });

    // The same request comment redelivered (same and new delivery ID): no new send.
    const redeliver = commentEvent({ id: commentId, body: renderRequestComment(request()) }, Date.now());
    expect((await post(e, redeliver)).body).toEqual({ outcome: "duplicate" });
    // Another top-level comment copying the request header: never executed.
    expect((await postRequest(e, Date.now())).res.body).toEqual({ outcome: "held", reason: "conflicting_comment" });
    // The same header on another allowed issue and on an issue outside the scope.
    expect((await post(e, commentEvent({ id: newId(), issueId: OTHER_ISSUE_ID, body: renderRequestComment(request()) }, Date.now()))).body)
      .toMatchObject({ outcome: "held" });
    expect((await post(e, commentEvent({ id: newId(), issueId: "00000000-0000-4000-8000-0000000032ff", body: renderRequestComment(request()) }, Date.now()))).body)
      .toMatchObject({ outcome: "ignored", reason: "issue_not_allowed" });
    // An ordinary reply and an ordinary top-level comment in the thread.
    expect((await post(e, commentEvent({ id: newId(), parentId: commentId, body: "Thanks, looking." }, Date.now() + 1))).body)
      .toEqual({ outcome: "ignored", reason: "not_top_level" });
    expect((await post(e, commentEvent({ id: newId(), body: "Unrelated note." }, Date.now()))).body).toMatchObject({ outcome: "ignored" });
    // Result-shaped replies that do not match: wrong parent, wrong request, wrong root line.
    const otherParent = newId();
    expect((await post(e, commentEvent({ id: newId(), parentId: otherParent, body: resultBody(commentId) }, Date.now() + 1))).body)
      .toEqual({ outcome: "held", reason: "result_mismatch" });
    expect((await post(e, commentEvent({ id: newId(), parentId: commentId, body: resultBody(otherParent) }, Date.now() + 1))).body)
      .toEqual({ outcome: "held", reason: "result_mismatch" });

    // Nothing above sent anything or moved the sequence.
    await runAlarm(stub, e, calls);
    expect(calls).toHaveLength(1);
    row = await requestRow(stub);
    expect(row.request).toMatchObject({ status: "acknowledged" });
    expect(row.seq).toBe(0);

    // Grok's one valid result in the same thread.
    const r1 = newId();
    const resultEvent = commentEvent({ id: r1, parentId: commentId, body: resultBody(commentId) }, Date.now() + 5);
    expect((await post(e, resultEvent)).body).toEqual({ outcome: "result_confirmed" });
    row = await requestRow(stub);
    expect(row.request).toMatchObject({ status: "result_confirmed", firstResultId: r1, resultSeq: 1 });
    expect(row.seq).toBe(1);

    // The same result redelivered with a new delivery ID: duplicate, sequence stays.
    expect((await post(e, resultEvent)).body).toEqual({ outcome: "duplicate" });
    // A second, different valid result: held, sequence stays, first result kept.
    const r2 = newId();
    expect((await post(e, commentEvent({ id: r2, parentId: commentId, body: resultBody(commentId) }, Date.now() + 6))).body)
      .toEqual({ outcome: "held", reason: "duplicate_result" });
    row = await requestRow(stub);
    expect(row.request).toMatchObject({ status: "duplicate_result_held", firstResultId: r1, conflictResultId: r2 });
    expect(row.seq).toBe(1);

    await runAlarm(stub, e, calls);
    expect(calls).toHaveLength(1);

    // Neither the key, the URL, the signing secret, the question nor the
    // result text is stored.
    const dump = await dumpStore(stub);
    for (const leaked of [GROK_KEY, GROK_URL, SECRET, QUESTION, RESULT_TEXT]) expect(dump).not.toContain(leaked);
    await cleanup(stub);
    expect(await takeBlockedAttempts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Lost answers and refusals are never sent again
// ---------------------------------------------------------------------------

describe("lost or unclear answers: never sent again on its own", () => {
  const cases: [string, () => Promise<Response>, string, string | null][] = [
    ["connection error", async () => { throw new TypeError("network connection lost"); }, "needs_check", "send_failed"],
    ["202 Accepted (not Grok Bot's documented answer)", async () => new Response(null, { status: 202 }), "needs_check", "unexpected_status_202"],
    ["302 redirect", async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid/" } }), "needs_check", "unexpected_status_302"],
    ["429", async () => new Response(null, { status: 429 }), "held", "refused:rate_limited"],
    ["401 (paused routine or wrong key)", async () => new Response(null, { status: 401 }), "held", "refused:http_401"],
    ["500", async () => new Response(null, { status: 500 }), "held", "refused:http_500"],
  ];

  it.each(cases)("%s -> %s, one call only", async (_name, answer, status, reason) => {
    const { ns, stub } = isolated("lost");
    const e = grokEnv({ RELAY_STORE: ns });
    const calls: Call[] = [];
    await postRequest(e);
    await runAlarm(stub, e, calls, answer);
    await runAlarm(stub, e, calls, answer);
    expect(calls).toHaveLength(1);
    expect((await requestRow(stub)).request).toMatchObject({ status, checkReason: reason });
    await cleanup(stub);
  });

  it("a send with no answer times out once, is not resent, and a later valid result is still confirmed", async () => {
    const { ns, stub } = isolated("timeout");
    const e = grokEnv({ RELAY_STORE: ns });
    const t0 = Date.now();
    const { commentId } = await postRequest(e, t0);
    let calls = 0;
    await runInDurableObject(stub, async (inst: RelayStore) => {
      internals(inst).env = e;
      const loaded = loadFieldGrokSetup(e, (async () => {
        calls++;
        return new Promise<Response>(() => {}); // never answers
      }) as typeof fetch);
      if (!loaded.ok) throw new Error("setup should be on");
      const deps = { ...loaded.setup, now: Date.now, sendTimeoutMs: 30 };
      await inst.dispatchDue(deps);
      await inst.dispatchDue(deps);
    });
    expect(calls).toBe(1);
    expect((await requestRow(stub)).request).toMatchObject({ status: "needs_check", checkReason: "send_timeout" });
    const r1 = newId();
    expect((await post(e, commentEvent({ id: r1, parentId: commentId, body: resultBody(commentId) }, Date.now() + 5))).body)
      .toEqual({ outcome: "result_confirmed" });
    expect((await requestRow(stub)).seq).toBe(1);
    await cleanup(stub);
  });

  it("no result within 10 minutes of the send -> needs_check, still no resend", async () => {
    const { ns, stub } = isolated("window");
    const e = grokEnv({ RELAY_STORE: ns });
    await postRequest(e);
    const calls: Call[] = [];
    await runAlarm(stub, e, calls);
    await runInDurableObject(stub, async (inst: RelayStore) => {
      const loaded = loadFieldGrokSetup(e, (async () => {
        throw new Error("must not be called");
      }) as typeof fetch);
      if (!loaded.ok) throw new Error("setup should be on");
      await inst.dispatchDue({ ...loaded.setup, now: () => Date.now() + OBSERVATION_WINDOW_MS + 1 });
    });
    expect(calls).toHaveLength(1);
    expect((await requestRow(stub)).request).toMatchObject({ status: "needs_check", checkReason: "no_result_in_window" });
    await cleanup(stub);
  });
});

// ---------------------------------------------------------------------------
// 6. Stop and emergency block: each switch alone stops sending
// ---------------------------------------------------------------------------

describe("stop switches: each one alone keeps Grok from being called", () => {
  it.each([
    ["RELAY_DISPATCH off (the configured default)", { RELAY_DISPATCH: "off" }],
    ["Grok key deleted", { GROK_WEBHOOK_KEY: undefined }],
    ["Grok URL deleted", { GROK_WEBHOOK_URL: undefined }],
    ["field-observe with RELAY_DISPATCH=grok and Grok Secrets set", { RELAY_MODE: "field-observe" }],
    ["local-mock with RELAY_DISPATCH=grok and Grok Secrets set", { RELAY_MODE: "local-mock" }],
  ])("%s: the request stays pending and nothing is called", async (_name, override) => {
    const { ns, stub } = isolated("off");
    await postRequest(grokEnv({ RELAY_STORE: ns }));
    const calls: Call[] = [];
    await runAlarm(stub, grokEnv({ RELAY_STORE: ns, ...override }), calls);
    expect(calls).toHaveLength(0);
    const row = await requestRow(stub);
    expect(row.request).toMatchObject({ status: "pending" });
    expect(row.attempts).toHaveLength(0);
    await cleanup(stub);
  });

  it("deactivating the request in the scope Secret cancels it at send time, for good", async () => {
    const { ns, stub } = isolated("inactive");
    await postRequest(grokEnv({ RELAY_STORE: ns }));
    const calls: Call[] = [];
    const stopped = grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: scopeJson(request({ active: false })) });
    await runAlarm(stub, stopped, calls);
    expect((await requestRow(stub)).request).toMatchObject({ status: "cancelled", checkReason: "request_inactive" });
    // Re-activating later does not bring it back.
    await runAlarm(stub, grokEnv({ RELAY_STORE: ns }), calls);
    expect(calls).toHaveLength(0);
    expect((await requestRow(stub)).request).toMatchObject({ status: "cancelled" });
    await cleanup(stub);
  });

  it("a registration moved to another issue is cancelled, not sent (request_scope_changed)", async () => {
    const { ns, stub } = isolated("moved");
    await postRequest(grokEnv({ RELAY_STORE: ns }));
    const calls: Call[] = [];
    const moved = grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: scopeJson(request({ issueId: OTHER_ISSUE_ID })) });
    await runAlarm(stub, moved, calls);
    expect(calls).toHaveLength(0);
    expect((await requestRow(stub)).request).toMatchObject({ status: "cancelled", checkReason: "request_scope_changed" });
    await cleanup(stub);
  });

  it("an expiry passed by send time closes the request without a call", async () => {
    const { ns, stub } = isolated("expired");
    await postRequest(grokEnv({ RELAY_STORE: ns }));
    const calls: Call[] = [];
    const past = grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: scopeJson(request({ expiresAt: "2020-01-01T00:00:00Z" })) });
    await runAlarm(stub, past, calls);
    expect(calls).toHaveLength(0);
    expect((await requestRow(stub)).request).toMatchObject({ status: "expired", checkReason: "request_expired" });
    await cleanup(stub);
  });

  it("an expired request comment is not accepted at all", async () => {
    const { ns, stub } = isolated("expired-intake");
    const e = grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: scopeJson(request({ expiresAt: "2020-01-01T00:00:00Z" })) });
    expect((await postRequest(e)).res.body).toMatchObject({ outcome: "ignored" });
    expect((await requestRow(stub)).request).toBeUndefined();
  });

  it("a comment whose question differs from the approved text by one character is held, not accepted", async () => {
    const { ns, stub } = isolated("text");
    const e = grokEnv({ RELAY_STORE: ns });
    const altered = renderRequestComment(request()).replace("never", "never ");
    expect((await postRequest(e, Date.now(), newId(), altered)).res.body).toMatchObject({ outcome: "held" });
    expect((await requestRow(stub)).request).toBeUndefined();
  });

  it("only Grok gets an adapter: another target is held with no_connection and nothing is called", async () => {
    const { ns, stub } = isolated("muse");
    const museScope = scopeJson(request({ target: "Muse" }));
    const e = grokEnv({ RELAY_STORE: ns, RELAY_INTAKE_SCOPE: museScope });
    await postRequest(e, Date.now(), newId(), renderRequestComment(request({ target: "Muse" })));
    const calls: Call[] = [];
    await runAlarm(stub, e, calls);
    expect(calls).toHaveLength(0);
    expect((await requestRow(stub)).request).toMatchObject({ status: "held", checkReason: "refused:no_connection" });
    await cleanup(stub);
  });

  it("the local mock fixture is never used in field-grok", () => {
    const loaded = loadFieldGrokSetup({
      RELAY_MODE: FIELD_GROK_MODE,
      RELAY_DISPATCH: "grok",
      LINEAR_WEBHOOK_SECRET: MOCK_INTAKE_CONFIG.signingSecret,
      RELAY_INTAKE_SCOPE: scopeJson(),
      GROK_WEBHOOK_URL: GROK_URL,
      GROK_WEBHOOK_KEY: GROK_KEY,
    });
    expect(loaded).toMatchObject({ ok: false, state: "misconfigured" });
  });
});

// ---------------------------------------------------------------------------
// 7. Concurrency: two alarm runs, one call
// ---------------------------------------------------------------------------

describe("concurrency", () => {
  it("two send passes started together make one Grok call", async () => {
    const { ns, stub } = isolated("concurrent");
    const e = grokEnv({ RELAY_STORE: ns });
    await postRequest(e);
    let calls = 0;
    await runInDurableObject(stub, async (inst: RelayStore) => {
      internals(inst).env = e;
      const loaded = loadFieldGrokSetup(e, (async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(null, { status: 200 });
      }) as typeof fetch);
      if (!loaded.ok) throw new Error("setup should be on");
      const deps = { ...loaded.setup, now: Date.now };
      await Promise.all([inst.dispatchDue(deps), inst.dispatchDue(deps), inst.dispatchDue(deps)]);
    });
    expect(calls).toBe(1);
    expect((await requestRow(stub)).request).toMatchObject({ status: "acknowledged" });
    await cleanup(stub);
  });
});

// ---------------------------------------------------------------------------
// 8. Deploy configuration
// ---------------------------------------------------------------------------

describe("wrangler.jsonc env.grok", () => {
  const config = JSON.parse(
    wranglerText
      .split("\n")
      .map((line) => line.replace(/^\s*\/\/.*$/, ""))
      .join("\n")
      .replace(/,(\s*[}\]])/g, "$1"),
  ) as Record<string, any>;

  it("is field-grok with sending off as configured, its own workers.dev address and logs", () => {
    const g = config.env.grok;
    expect(g.vars).toEqual({ RELAY_MODE: "field-grok", RELAY_DISPATCH: "off" });
    expect(g.workers_dev).toBe(true);
    expect(g.preview_urls).toBe(false);
    expect(g.durable_objects).toEqual({ bindings: [{ name: "RELAY_STORE", class_name: "RelayStore" }] });
    expect(g.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    expect(g.routes).toBeUndefined();
    expect(g.name).toBeUndefined();
  });

  it("names no Grok URL, key or Secret value", () => {
    const text = JSON.stringify(config);
    expect(text).not.toMatch(/GROK_WEBHOOK_URL"|GROK_WEBHOOK_KEY"|https:\/\/[^"]*grok/i);
    expect(text).not.toMatch(/account_id/);
  });

  it("the type of a dispatch switch value is checked exactly", () => {
    // `RELAY_DISPATCH` in env.grok is "off": a plain `wrangler deploy --env grok` sends nothing.
    expect(loadFieldGrokSetup({ ...config.env.grok.vars }).ok).toBe(false);
  });
});
