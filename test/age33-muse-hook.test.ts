import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIELD_MUSE_MODE, loadFieldMuseSetup, STANDIN_DISPATCH_SWITCH } from "../src/bots/muse-field";
import {
  hookStep,
  HOOK_POLL_INTERVAL_MS,
  INITIAL_HOOK_STATE,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  readSignalAnswer,
  shouldPoll,
  type HookDecision,
  type HookState,
  type LedgerView,
} from "../src/bots/muse-hook";
import {
  EMPTY_LEDGER,
  ledgerView,
  LinearUnavailableError,
  runMuse,
  type LedgerEntry,
  type MuseLedger,
  type MuseRunDeps,
  type ThreadReply,
} from "../src/bots/muse-run";
import worker from "../src/index";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import { parseConfirmationComment } from "../src/linear/confirmation";
import { handleLinearEvent } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { handleMuseSignal } from "../src/muse-signal";
import { RelayStore, SIGNAL_BURST } from "../src/relay-store";
import wranglerText from "../wrangler.jsonc?raw";

// AGE-33: Muse's lightweight hook and the report to the first conversation.
//
// Part A checks the relay side (field-muse mode, the stand-in send step and
// the served-read count). Parts B and C check the reference model of Muse's
// hook and run (src/bots/muse-hook.ts, src/bots/muse-run.ts). Part D runs
// the stage 3 timeline (5 min idle -> one sequence step -> processed within
// 5 min -> 5 min idle) against the real relay store with a simulated clock,
// a mock Linear thread and a mock first conversation.
//
// Every value is synthetic and no test reaches the network (test/setup.ts
// fails any test that tries).

const MIN = 60_000;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const BASE = "http://relay.test";
const SIGNAL_URL = `${BASE}/v1/muse/signal`;
const EVENTS_URL = `${BASE}/v1/linear/events`;
const CONVERSATION = "conversation-synthetic-0001";

type Body = Record<string, unknown>;
type Incoming = Parameters<typeof worker.fetch>[0];
type Stub = DurableObjectStub<RelayStore>;

let counter = 0;
function isolated(label: string) {
  const namespace = env.RELAY_STORE;
  const id = namespace.idFromName(`age33-${label}-${++counter}-${crypto.randomUUID()}`);
  const ns = { idFromName: () => id, get: (i: DurableObjectId) => namespace.get(i) } as unknown as Env["RELAY_STORE"];
  return { ns, stub: namespace.get(id) as Stub };
}

const newId = () => `00000000-0000-4000-8000-${crypto.randomUUID().slice(-12)}`;
const internals = (inst: RelayStore) => inst as unknown as { env: Env };

function resultBody(requestId: string, rootId: string, text = "Synthetic AGE-33 review text."): string {
  return [
    `[Grok Bot | 공동 COO | 검토 결과 · 요청 ${requestId}]`,
    `요청 ID: ${requestId}`,
    `원댓글 ID: ${rootId}`,
    "상태: 완료",
    `검토 결과: ${text}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// A. Relay side: field-muse mode
// ---------------------------------------------------------------------------

const SECRET = "fake-age33-field-secret-not-a-credential";
const WEBHOOK_ID = "00000000-0000-4000-8000-0000000033b1";
const ORG_ID = "00000000-0000-4000-8000-0000000033c1";
const ISSUE_ID = "00000000-0000-4000-8000-0000000033a1";

function fieldRequest(overrides: Partial<RegisteredRequest> = {}): RegisteredRequest {
  return {
    requestId: "R-0033-0001",
    issueId: ISSUE_ID,
    target: "Grok",
    question: "Synthetic AGE-33 question, never sent anywhere.",
    expiresAt: "2099-12-31T23:59:00+09:00",
    active: true,
    ...overrides,
  };
}

function museEnv(ns: Env["RELAY_STORE"], overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    RELAY_STORE: ns,
    RELAY_MODE: FIELD_MUSE_MODE,
    RELAY_DISPATCH: STANDIN_DISPATCH_SWITCH,
    LINEAR_WEBHOOK_SECRET: SECRET,
    RELAY_INTAKE_SCOPE: JSON.stringify({
      webhookId: WEBHOOK_ID,
      organizationId: ORG_ID,
      allowedIssueIds: [ISSUE_ID],
      requests: [fieldRequest()],
    }),
    ...overrides,
  } as unknown as Env;
}

function fieldEvent(data: Body, at: number): Body {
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

async function postField(e: Env, event: Body) {
  const raw = JSON.stringify(event);
  const req = new Request(EVENTS_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "linear-signature": await signLinearBody(raw, SECRET),
      "linear-delivery": crypto.randomUUID(),
      "linear-event": "Comment",
    },
    body: raw,
  }) as Incoming;
  const res = await worker.fetch(req, e);
  return { status: res.status, body: (await res.json()) as Body };
}

async function getSignal(e: Env) {
  const res = await worker.fetch(new Request(SIGNAL_URL) as Incoming, e);
  return { status: res.status, text: await res.text(), cache: res.headers.get("cache-control") };
}

async function runAlarm(stub: Stub, e: Env) {
  await runInDurableObject(stub, async (inst: RelayStore, state) => {
    internals(inst).env = e;
    await inst.alarm();
    await state.storage.deleteAlarm();
    internals(inst).env = env;
  });
}

async function tableRows(stub: Stub, sql: string) {
  return runInDurableObject(stub, (_i: RelayStore, state) => state.storage.sql.exec(sql).toArray());
}

describe("A1. wrangler env.muse", () => {
  const config = JSON.parse(
    wranglerText
      .split("\n")
      .map((l) => l.replace(/^\s*\/\/.*$/, ""))
      .join("\n"),
  ) as Record<string, any>;

  it("is field-muse with the stand-in off, its own storage binding and no preview URLs", () => {
    const m = config.env.muse;
    expect(m.vars).toEqual({ RELAY_MODE: "field-muse", RELAY_DISPATCH: "off" });
    expect(m.workers_dev).toBe(true);
    expect(m.preview_urls).toBe(false);
    expect(m.routes).toBeUndefined();
    expect(m.durable_objects).toEqual({ bindings: [{ name: "RELAY_STORE", class_name: "RelayStore" }] });
    expect(m.observability).toEqual({ enabled: true, head_sampling_rate: 1 });
    // A plain deploy has the stand-in off.
    expect(loadFieldMuseSetup({ ...m.vars }).ok).toBe(false);
  });
});

describe("A2. the stand-in switch", () => {
  const scope = museEnv(env.RELAY_STORE);
  it.each([
    ["mode field-grok", { RELAY_MODE: "field-grok" }],
    ["mode field-observe", { RELAY_MODE: "field-observe" }],
    ["mode local-mock", { RELAY_MODE: "local-mock" }],
    ["dispatch off", { RELAY_DISPATCH: "off" }],
    ["dispatch grok", { RELAY_DISPATCH: "grok" }],
    ["dispatch mock", { RELAY_DISPATCH: "mock" }],
    ["dispatch Standin", { RELAY_DISPATCH: "Standin" }],
    ["dispatch missing", { RELAY_DISPATCH: undefined }],
  ])("is off with %s", (_label, patch) => {
    expect(loadFieldMuseSetup({ ...scope, ...patch } as never)).toEqual({ ok: false, state: "off", problems: [] });
  });

  it("is misconfigured, naming checks only, when the scope does not load", () => {
    const r = loadFieldMuseSetup({ ...scope, RELAY_INTAKE_SCOPE: undefined } as never);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.state).toBe("misconfigured");
      expect(r.problems.join(" ")).not.toContain(SECRET);
    }
  });

  it("is on with every switch, and looks requests up in the Secret scope", () => {
    const r = loadFieldMuseSetup(scope as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lookup("R-0033-0001")?.issueId).toBe(ISSUE_ID);
      expect(r.lookup("R-0000-0001")).toBeUndefined();
    }
  });
});

describe("A3. GET /v1/muse/signal by mode", () => {
  it("answers {v,seq} in field-muse, with no-store", async () => {
    const { ns } = isolated("route");
    const r = await getSignal(museEnv(ns, { RELAY_DISPATCH: "off" }));
    expect(r).toEqual({ status: 200, text: '{"v":1,"seq":0}', cache: "no-store" });
  });

  it.each(["field-observe", "field-grok", "production", ""])("stays 404 in %j and opens no store", async (mode) => {
    const { ns, stub } = isolated("route404");
    const r = await getSignal(museEnv(ns, { RELAY_MODE: mode }));
    expect(r.status).toBe(404);
    expect(await stub.signalReadCounts()).toEqual([]);
  });
});

describe("A4. field-muse end to end, stand-in on: one result raises the sequence once, no bot call", () => {
  it("request -> stand-in send (no network) -> result -> seq 1 -> Muse reply recorded, seq stays", async () => {
    const { ns, stub } = isolated("e2e");
    const e = museEnv(ns);
    const now = Date.now();
    const rootId = newId();
    const req = fieldRequest();
    expect(await postField(e, fieldEvent({ id: rootId, body: renderRequestComment(req) }, now))).toEqual({
      status: 200,
      body: { outcome: "accepted" },
    });
    await runAlarm(stub, e);
    const sends = await stub.mockSendRequests();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.authorization).toBe("Bearer [redacted]");
    expect(sends[0]!.url.endsWith(".invalid/v1/review-request")).toBe(true);
    expect((await stub.dispatchSnapshot()).requests[0]!.status).toBe("acknowledged");
    expect((await getSignal(e)).text).toBe('{"v":1,"seq":0}');

    const resultId = newId();
    const res = await postField(e, fieldEvent({ id: resultId, parentId: rootId, body: resultBody(req.requestId, rootId) }, now + 1000));
    expect(res).toEqual({ status: 200, body: { outcome: "result_confirmed" } });
    expect((await getSignal(e)).text).toBe('{"v":1,"seq":1}');

    // Muse's confirmation reply: recorded with its request and comment IDs, never a result.
    const confirmId = newId();
    const confirm = [`[Muse | 공동 COO · PM | PM 확인 · 요청 ${req.requestId}]`, "확인: synthetic"].join("\n");
    expect(await postField(e, fieldEvent({ id: confirmId, parentId: rootId, body: confirm }, now + 2000))).toEqual({
      status: 200,
      body: { outcome: "ignored", reason: "confirmation_reply" },
    });
    expect((await getSignal(e)).text).toBe('{"v":1,"seq":1}');
    const confirmations = await tableRows(
      stub,
      `SELECT request_id, comment_id FROM intake_receipts WHERE reason = 'confirmation_reply'`,
    );
    expect(confirmations).toEqual([{ request_id: req.requestId, comment_id: confirmId }]);
    const served = (await stub.signalReadCounts()).reduce((n, r) => n + r.served, 0);
    expect(served).toBe(3);
  });

  it("with the stand-in off, the request stays pending and a result does not move the sequence", async () => {
    const { ns, stub } = isolated("off");
    const e = museEnv(ns, { RELAY_DISPATCH: "off" });
    const now = Date.now();
    const rootId = newId();
    const req = fieldRequest();
    await postField(e, fieldEvent({ id: rootId, body: renderRequestComment(req) }, now));
    await runAlarm(stub, e);
    expect(await stub.mockSendRequests()).toEqual([]);
    const res = await postField(e, fieldEvent({ id: newId(), parentId: rootId, body: resultBody(req.requestId, rootId) }, now + 1000));
    expect(res).toEqual({ status: 200, body: { outcome: "held", reason: "result_before_send" } });
    expect((await getSignal(e)).text).toBe('{"v":1,"seq":0}');
  });
});

describe("A5. served signal reads are counted per minute, refused reads are not", () => {
  it("counts each served read in its UTC minute and never the 429s", async () => {
    const { stub } = isolated("count");
    for (let i = 0; i < SIGNAL_BURST + 3; i++) await stub.readSignal(T0 + i);
    await stub.readSignal(T0 + MIN);
    await stub.readSignal(T0 + 2 * MIN);
    expect(await stub.signalReadCounts()).toEqual([
      { minute: "2026-12-20T00:00", served: SIGNAL_BURST },
      { minute: "2026-12-20T00:01", served: 1 },
      { minute: "2026-12-20T00:02", served: 1 },
    ]);
    expect((await stub.dispatchSnapshot()).seq).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// B. Hook reference model
// ---------------------------------------------------------------------------

const view = (over: Partial<LedgerView> = {}): LedgerView => ({ processed: null, finished: null, openEntries: 0, ...over });
const ok = (seq: number) => ({ kind: "ok" as const, seq });
const hook = (over: Partial<HookState> = {}): HookState => ({ ...INITIAL_HOOK_STATE, ...over });

describe("B1. reading the signal answer", () => {
  it.each([
    ['{"v":1,"seq":0}', ok(0)],
    ['{"seq":42,"v":1}', ok(42)],
  ])("accepts exactly v and seq: %s", (text, want) => {
    expect(readSignalAnswer(200, null, text, T0)).toEqual(want);
  });

  it.each([
    '{"v":1,"seq":42,"pending":true}',
    '{"v":2,"seq":42}',
    '{"v":1,"seq":-1}',
    '{"v":1,"seq":1.5}',
    '{"v":1,"seq":"42"}',
    `{"v":1,"seq":${Number.MAX_SAFE_INTEGER + 2}}`,
    '{"v":1}',
    "[1,42]",
    "null",
    "not json",
  ])("rejects %s as malformed", (text) => {
    expect(readSignalAnswer(200, null, text, T0)).toEqual({ kind: "failed", reason: "malformed" });
  });

  it("maps 429/503 to retry with Retry-After, other statuses to failed", () => {
    expect(readSignalAnswer(429, "12", "", T0)).toEqual({ kind: "retry", status: 429, retryAfterMs: 12_000 });
    expect(readSignalAnswer(503, null, "", T0)).toEqual({ kind: "retry", status: 503, retryAfterMs: null });
    expect(readSignalAnswer(404, null, "", T0)).toEqual({ kind: "failed", reason: "http_404" });
    expect(readSignalAnswer(500, "5", "", T0)).toEqual({ kind: "failed", reason: "http_500" });
  });

  it("parses Retry-After as seconds or an HTTP date, capped and never negative", () => {
    expect(parseRetryAfter("0", T0)).toBe(0);
    expect(parseRetryAfter("90", T0)).toBe(90_000);
    expect(parseRetryAfter(new Date(T0 + 30_000).toUTCString(), T0)).toBe(30_000);
    expect(parseRetryAfter(new Date(T0 - 30_000).toUTCString(), T0)).toBe(0);
    expect(parseRetryAfter("999999", T0)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("soon", T0)).toBeNull();
    expect(parseRetryAfter(null, T0)).toBeNull();
  });
});

describe("B2. hook step", () => {
  it("first good read with nothing open: baseline, no wake", () => {
    const r = hookStep(INITIAL_HOOK_STATE, ok(7), view(), T0);
    expect(r.decision).toEqual({ action: "quiet", reason: "baseline" });
    expect(r.state).toMatchObject({ seen: 7, baseline: 7, attempt: null, lastGoodAt: T0 });
  });

  it("first good read with an open entry: halts instead of overwriting", () => {
    const r = hookStep(INITIAL_HOOK_STATE, ok(7), view({ openEntries: 1 }), T0);
    expect(r.decision).toEqual({ action: "halt", reason: "baseline_with_open_entries" });
    expect(r.state.seen).toBeNull();
    expect(shouldPoll(r.state, T0 + MIN)).toBe(false);
  });

  it("first read when the ledger already processed something: state_invalid", () => {
    expect(hookStep(INITIAL_HOOK_STATE, ok(7), view({ processed: 3 }), T0).decision).toEqual({ action: "halt", reason: "state_invalid" });
  });

  it("same value: quiet, nothing else changes", () => {
    const s = hook({ seen: 7, baseline: 7 });
    const r = hookStep(s, ok(7), view(), T0);
    expect(r.decision).toEqual({ action: "quiet", reason: "no_change" });
    expect(r.state).toEqual({ ...s, lastGoodAt: T0 });
  });

  it("increase: seen moves, attempt 1 saved, one wake; processed is not the hook's to change", () => {
    const r = hookStep(hook({ seen: 7, baseline: 7 }), ok(8), view(), T0);
    expect(r.decision).toEqual({ action: "wake", seq: 8, attempt: 1 });
    expect(r.state).toMatchObject({ seen: 8, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 } });
  });

  it("several steps in one interval: one wake for the latest value", () => {
    const r = hookStep(hook({ seen: 7, baseline: 7 }), ok(10), view(), T0);
    expect(r.decision).toEqual({ action: "wake", seq: 10, attempt: 1 });
  });

  it("while a wake is unfinished: no second wake, even if the value rises again", () => {
    const s = hook({ seen: 8, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 } });
    expect(hookStep(s, ok(8), view(), T0 + MIN).decision).toEqual({ action: "quiet", reason: "in_flight" });
    const r = hookStep(s, ok(9), view(), T0 + MIN);
    expect(r.decision).toEqual({ action: "quiet", reason: "in_flight" });
    expect(r.state.seen).toBe(9);
    expect(r.state.attempt).toEqual(s.attempt);
  });

  it("after the wake finished and processed caught up: quiet", () => {
    const s = hook({ seen: 8, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 } });
    expect(hookStep(s, ok(8), view({ processed: 8, finished: { seq: 8, n: 1 } }), T0).decision).toEqual({ action: "quiet", reason: "no_change" });
  });

  it("after a finished wake that did not process: no automatic second try (AGE-34)", () => {
    const s = hook({ seen: 8, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 } });
    const r = hookStep(s, ok(8), view({ finished: { seq: 8, n: 1 } }), T0 + 20 * MIN);
    expect(r.decision).toEqual({ action: "quiet", reason: "already_attempted" });
  });

  it("a value that rose during an unfinished wake is woken for once that wake finishes", () => {
    const s = hook({ seen: 9, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 } });
    const r = hookStep(s, ok(9), view({ processed: 8, finished: { seq: 8, n: 1 } }), T0 + MIN);
    expect(r.decision).toEqual({ action: "wake", seq: 9, attempt: 1 });
  });

  it("decrease: halts, keeps seen, stops polling", () => {
    const r = hookStep(hook({ seen: 8, baseline: 8 }), ok(3), view(), T0);
    expect(r.decision).toEqual({ action: "halt", reason: "sequence_decreased" });
    expect(r.state.seen).toBe(8);
    expect(shouldPoll(r.state, T0 + 10 * MIN)).toBe(false);
  });

  it("429/503: last good values kept, Retry-After followed with no request before it", () => {
    const s = hook({ seen: 8, baseline: 7, attempt: { seq: 8, n: 1, startedAt: T0 }, lastGoodAt: T0 - MIN });
    const r = hookStep(s, { kind: "retry", status: 429, retryAfterMs: 150_000 }, view(), T0);
    expect(r.decision).toEqual({ action: "quiet", reason: "retry_later" });
    expect(r.state).toEqual({ ...s, retryAt: T0 + 150_000 });
    expect(shouldPoll(r.state, T0 + MIN)).toBe(false);
    expect(shouldPoll(r.state, T0 + 2 * MIN)).toBe(false);
    expect(shouldPoll(r.state, T0 + 3 * MIN)).toBe(true);
    const r503 = hookStep(s, { kind: "retry", status: 503, retryAfterMs: null }, view(), T0);
    expect(r503.state).toEqual({ ...s, retryAt: null });
  });

  it("a failed or malformed read changes nothing", () => {
    const s = hook({ seen: 8, baseline: 8, lastGoodAt: T0 - MIN });
    const r = hookStep(s, { kind: "failed", reason: "malformed" }, view(), T0);
    expect(r).toEqual({ state: s, decision: { action: "quiet", reason: "read_failed" } });
  });

  it("the next good read clears the retry time", () => {
    const r = hookStep(hook({ seen: 8, baseline: 8, retryAt: T0 }), ok(8), view(), T0);
    expect(r.state.retryAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// C. Muse run reference model (mock Linear, mock conversation)
// ---------------------------------------------------------------------------

const ROOT = "00000000-0000-4000-8000-000000003301";

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    requestId: "R-0033-0001",
    issueId: ISSUE_ID,
    rootCommentId: ROOT,
    conversationRef: CONVERSATION,
    expiresAt: "2099-12-31T23:59:00+09:00",
    status: "awaiting_result",
    resultCommentId: null,
    confirmReplyId: null,
    report: null,
    note: null,
    ...over,
  };
}

/** Mock Linear: one thread per root, counted calls, optional failures. */
class MockLinear {
  replies: ThreadReply[] = [];
  reads = 0;
  writes = 0;
  failRead: LinearUnavailableError | null = null;
  /** Write the reply but throw as if the answer was lost. */
  loseWriteAnswer = false;
  onWrite: (reply: ThreadReply) => Promise<void> = async () => {};
  constructor(private readonly clock: () => number) {}
  add(body: string, parentId = ROOT, id = newId()) {
    this.replies.push({ id, parentId, body, createdAt: this.clock() });
    return id;
  }
  port(): MuseRunDeps["linear"] {
    return {
      listReplies: async (_issue, root) => {
        this.reads++;
        if (this.failRead) throw this.failRead;
        return this.replies.filter((r) => r.parentId === root).map((r) => ({ ...r }));
      },
      postReply: async (_issue, parentId, body) => {
        this.writes++;
        const reply = { id: newId(), parentId, body, createdAt: this.clock() };
        this.replies.push(reply);
        await this.onWrite(reply);
        if (this.loseWriteAnswer) throw new Error("connection reset");
        return { id: reply.id };
      },
    };
  }
}

/** Hook and ledger kept as JSON text, as a restart would see them; every save is a checkpoint. */
class Muse {
  hookText = JSON.stringify(INITIAL_HOOK_STATE);
  ledgerText = JSON.stringify(EMPTY_LEDGER);
  checkpoints: MuseLedger[] = [];
  reports: { conversationRef: string; text: string }[] = [];
  failReport = false;
  /** 1-based number of the saveLedger call to fail (nothing saved), or null. */
  failSaveAt: number | null = null;
  saves = 0;
  constructor(
    readonly linear: MockLinear,
    readonly clock: () => number,
  ) {}
  get hook(): HookState {
    return JSON.parse(this.hookText) as HookState;
  }
  set hook(s: HookState) {
    this.hookText = JSON.stringify(s);
  }
  get ledger(): MuseLedger {
    return JSON.parse(this.ledgerText) as MuseLedger;
  }
  set ledger(l: MuseLedger) {
    this.ledgerText = JSON.stringify(l);
  }
  deps(): MuseRunDeps {
    return {
      loadHook: async () => this.hook,
      loadLedger: async () => this.ledger,
      saveLedger: async (l) => {
        if (++this.saves === this.failSaveAt) throw new Error("ledger save failed");
        this.ledger = l;
        this.checkpoints.push(JSON.parse(JSON.stringify(l)) as MuseLedger);
      },
      linear: this.linear.port(),
      report: async (conversationRef, text) => {
        if (this.failReport) throw new Error("report failed");
        this.reports.push({ conversationRef, text });
        return { messageRef: `msg-${this.reports.length}` };
      },
      now: this.clock,
    };
  }
}

function museWith(entries: LedgerEntry[], attemptSeq = 8, processed: number | null = 7) {
  let now = T0;
  const clock = () => now;
  const linear = new MockLinear(clock);
  const muse = new Muse(linear, clock);
  muse.hook = hook({ seen: attemptSeq, baseline: 7, attempt: { seq: attemptSeq, n: 1, startedAt: T0 } });
  muse.ledger = { ...EMPTY_LEDGER, processed, entries };
  return { muse, linear, advance: (ms: number) => (now += ms) };
}

describe("C1. one valid result: one reply, processed, one report, in that order", () => {
  it("saves reply ID + report_pending, then processed, then the report evidence", async () => {
    const { muse, linear } = museWith([entry()]);
    const resultId = linear.add(resultBody("R-0033-0001", ROOT));
    const out = await runMuse(8, muse.deps());
    expect(out).toEqual({ outcome: "processed", replied: ["R-0033-0001"], reported: ["R-0033-0001"], reportFailed: [], stopped: [] });
    expect(linear.writes).toBe(1);
    expect(muse.reports).toHaveLength(1);
    expect(muse.reports[0]!.conversationRef).toBe(CONVERSATION);

    const [c1, c2, c3, c4] = muse.checkpoints;
    expect(muse.checkpoints).toHaveLength(4);
    expect(c1!.processed).toBe(7);
    expect(c1!.entries[0]).toMatchObject({ status: "report_pending", resultCommentId: resultId, report: null });
    expect(c1!.entries[0]!.confirmReplyId).not.toBeNull();
    expect(c2!.processed).toBe(8);
    expect(c2!.finished).toMatchObject({ seq: 8, n: 1, outcome: "processed" });
    expect(c2!.entries[0]!.status).toBe("report_pending");
    // The report call is marked as started before it is made (F3), then the evidence is saved.
    expect(c3!.entries[0]).toMatchObject({ status: "report_pending", note: "report_in_progress", report: null });
    expect(c4!.entries[0]).toMatchObject({ status: "reported", note: null, report: { at: T0, messageRef: "msg-1" } });

    // The reply is a PM confirmation, never a result header.
    const reply = linear.replies.find((r) => r.id === c1!.entries[0]!.confirmReplyId)!;
    expect(reply.body.split("\n")[0]).toBe("[Muse | 공동 COO · PM | PM 확인 · 요청 R-0033-0001]");
    expect(reply.parentId).toBe(ROOT);
  });

  it("a second wake for the same attempt is stale: no Linear read, no reply, no report", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    await runMuse(8, muse.deps());
    const reads = linear.reads;
    expect(await runMuse(8, muse.deps())).toEqual({ outcome: "stale_wake" });
    expect(await runMuse(9, muse.deps())).toEqual({ outcome: "stale_wake" });
    expect([linear.reads, linear.writes, muse.reports.length]).toEqual([reads, 1, 1]);
  });
});

describe("C2. no duplicate reply or report", () => {
  it("an existing confirmation reply for the request is recorded, not written again", async () => {
    const { muse, linear } = museWith([entry()]);
    const resultId = linear.add(resultBody("R-0033-0001", ROOT));
    const existing = linear.add(
      ["[Muse | 공동 COO · PM | PM 확인 · 요청 R-0033-0001]", "요청 ID: R-0033-0001", `결과 댓글 ID: ${resultId}`, "이전 실행"].join("\n"),
    );
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ outcome: "processed", replied: [], reported: ["R-0033-0001"] });
    expect(linear.writes).toBe(0);
    expect(muse.ledger.entries[0]!.confirmReplyId).toBe(existing);
  });

  it("a write whose answer was lost is found by reading again, not written twice", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    linear.loseWriteAnswer = true;
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ outcome: "processed", replied: ["R-0033-0001"] });
    expect(linear.writes).toBe(1);
    expect(muse.ledger.entries[0]!.confirmReplyId).toBe(linear.replies.at(-1)!.id);
  });

  it("two different valid results: entry stopped, no reply, no report", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT, "first"));
    linear.add(resultBody("R-0033-0001", ROOT, "second"));
    const out = await runMuse(8, muse.deps());
    expect(out).toEqual({ outcome: "processed", replied: [], reported: [], reportFailed: [], stopped: ["R-0033-0001"] });
    expect([linear.writes, muse.reports.length]).toEqual([0, 0]);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "stopped", note: "duplicate_results" });
  });

  it("results for another request, another thread, a wrong root or an incomplete status are not valid", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0009", ROOT));
    linear.add(resultBody("R-0033-0001", ROOT).replace("상태: 완료", "상태: 진행 중"));
    linear.add(resultBody("R-0033-0001", "00000000-0000-4000-8000-0000000033ff"));
    linear.add(resultBody("R-0033-0001", ROOT), "00000000-0000-4000-8000-0000000033fe");
    const out = await runMuse(8, muse.deps());
    // No valid result: processed stays (F1).
    expect(out).toEqual({ outcome: "no_result_yet" });
    expect(muse.ledger.entries[0]!.status).toBe("awaiting_result");
    expect(muse.ledger.processed).toBe(7);
  });

  it("reported and stopped entries are not touched by a later wake", async () => {
    const done = entry({ requestId: "R-0033-0002", status: "reported", report: { at: T0, messageRef: "m" } });
    const stopped = entry({ requestId: "R-0033-0003", status: "stopped", note: "duplicate_results" });
    const { muse, linear } = museWith([done, stopped]);
    await runMuse(8, muse.deps());
    expect([linear.reads, linear.writes, muse.reports.length]).toEqual([0, 0, 0]);
  });

  it("an expired entry is stopped without a Linear read", async () => {
    const { muse, linear } = museWith([entry({ expiresAt: "2026-12-19T00:00:00Z" })]);
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ stopped: ["R-0033-0001"] });
    expect(linear.reads).toBe(0);
  });
});

describe("C3. failures keep the last good state", () => {
  it("Linear 429 with Retry-After: nothing written, processed unchanged, the wait is kept", async () => {
    const { muse, linear, advance } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    linear.failRead = new LinearUnavailableError(429, 5 * MIN);
    expect(await runMuse(8, muse.deps())).toEqual({ outcome: "linear_unavailable", status: 429 });
    expect(muse.ledger).toMatchObject({ processed: 7, linearRetryAt: T0 + 5 * MIN, finished: { seq: 8, n: 1, outcome: "linear_unavailable_429" } });
    expect(muse.ledger.entries[0]!.status).toBe("awaiting_result");
    expect(linear.writes).toBe(0);

    // A later wake before the wait ends does not read Linear.
    advance(2 * MIN);
    linear.failRead = null;
    muse.hook = hook({ seen: 9, baseline: 7, attempt: { seq: 9, n: 1, startedAt: T0 + 2 * MIN } });
    const reads = linear.reads;
    expect(await runMuse(9, muse.deps())).toEqual({ outcome: "linear_wait" });
    expect(linear.reads).toBe(reads);
    expect(muse.ledger.processed).toBe(7);
  });

  it("Linear 503 without Retry-After: same, and the next wake reads again", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    linear.failRead = new LinearUnavailableError(503);
    await runMuse(8, muse.deps());
    expect(muse.ledger).toMatchObject({ processed: 7, linearRetryAt: null });
    linear.failRead = null;
    muse.hook = hook({ seen: 9, baseline: 7, attempt: { seq: 9, n: 1, startedAt: T0 } });
    expect(await runMuse(9, muse.deps())).toMatchObject({ outcome: "processed", reported: ["R-0033-0001"] });
    expect(muse.ledger.processed).toBe(9);
  });

  it("report failure: reply kept, processed raised, report_pending stays for a person, never resent", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    muse.failReport = true;
    expect(await runMuse(8, muse.deps())).toMatchObject({ outcome: "processed", replied: ["R-0033-0001"], reported: [], reportFailed: ["R-0033-0001"] });
    expect(muse.ledger.processed).toBe(8);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "report_pending", note: "report_failed", report: null });

    // Even a later wake does not reply or report again on its own.
    muse.failReport = false;
    muse.hook = hook({ seen: 9, baseline: 7, attempt: { seq: 9, n: 1, startedAt: T0 } });
    await runMuse(9, muse.deps());
    expect([linear.writes, muse.reports.length]).toEqual([1, 0]);
  });
});

// ---------------------------------------------------------------------------
// D. Stage 3 timeline against the real relay store (simulated clock)
// ---------------------------------------------------------------------------

const CONFIG = MOCK_INTAKE_CONFIG;
const REQ = CONFIG.requests[0]!;

interface Counters {
  signalHttp: number;
  wakes: number;
  linearReads: number;
  linearWrites: number;
  reports: number;
}

class Stage3 {
  now = T0 - 3 * MIN;
  readonly linear = new MockLinear(() => this.now);
  readonly muse = new Muse(this.linear, () => this.now);
  readonly decisions: { at: number; decision: HookDecision | { action: "skip" } }[] = [];
  signalHttp = 0;
  wakes = 0;
  crashNextRun = false;
  constructor(readonly store: Stub) {
    // Linear's webhook: every comment written in the thread is delivered to the relay.
    this.linear.onWrite = async (reply) => {
      await this.deliver({ id: reply.id, parentId: reply.parentId, body: reply.body }, reply.createdAt);
    };
  }

  async deliver(data: Body, at: number) {
    const event = {
      action: "create",
      type: "Comment",
      createdAt: new Date(at).toISOString(),
      organizationId: CONFIG.organizationId,
      webhookId: CONFIG.webhookId,
      webhookTimestamp: at,
      data: { issueId: MOCK_ISSUE_ID, ...data },
    };
    const raw = JSON.stringify(event);
    const headers = new Headers({ "linear-delivery": crypto.randomUUID(), "linear-signature": await signLinearBody(raw, CONFIG.signingSecret) });
    const res = await handleLinearEvent(new Request(EVENTS_URL, { method: "POST", headers, body: raw }), {
      config: CONFIG,
      store: this.store,
      now: () => at,
    });
    return (await res.json()) as { outcome?: string; reason?: string };
  }

  /** One 60 s hook tick: at most one signal read; AI only on a wake. */
  async tick() {
    const hookState = this.muse.hook;
    if (!shouldPoll(hookState, this.now)) {
      this.decisions.push({ at: this.now, decision: { action: "skip" } });
      return;
    }
    this.signalHttp++;
    const at = this.now;
    const res = await handleMuseSignal(new Request(SIGNAL_URL), { readSignal: (n) => this.store.readSignal(n) }, () => at);
    const reading = readSignalAnswer(res.status, res.headers.get("retry-after"), await res.text(), at);
    const step = hookStep(hookState, reading, ledgerView(this.muse.ledger), at);
    this.muse.hook = step.state; // saved before any wake
    this.decisions.push({ at, decision: step.decision });
    if (step.decision.action === "wake") {
      this.wakes++;
      if (this.crashNextRun) {
        this.crashNextRun = false;
        return; // the woken run dies before doing anything
      }
      await runMuse(step.decision.seq, this.muse.deps());
    }
  }

  async ticksFor(minutes: number) {
    for (let i = 0; i < minutes; i++) {
      await this.tick();
      this.now += HOOK_POLL_INTERVAL_MS;
    }
  }

  counters(): Counters {
    return {
      signalHttp: this.signalHttp,
      wakes: this.wakes,
      linearReads: this.linear.reads,
      linearWrites: this.linear.writes,
      reports: this.muse.reports.length,
    };
  }

  /** The user's request in the first conversation: ledger entry, request comment, relay send. */
  async userRequest() {
    const rootId = newId();
    this.linear.replies.push({ id: rootId, parentId: null, body: renderRequestComment(REQ), createdAt: this.now });
    expect(await this.deliver({ id: rootId, body: renderRequestComment(REQ) }, this.now)).toEqual({ outcome: "accepted" });
    const at = this.now;
    await runInDurableObject(this.store, (inst: RelayStore) =>
      inst.dispatchDue({ sender: inst.mockSender(() => at), lookup: (id) => CONFIG.requests.find((r) => r.requestId === id), now: () => at }),
    );
    const l = this.muse.ledger;
    this.muse.ledger = {
      ...l,
      entries: [
        ...l.entries,
        {
          requestId: REQ.requestId,
          issueId: MOCK_ISSUE_ID,
          rootCommentId: rootId,
          conversationRef: CONVERSATION,
          expiresAt: REQ.expiresAt,
          status: "awaiting_result",
          resultCommentId: null,
          confirmReplyId: null,
          report: null,
          note: null,
        },
      ],
    };
    return rootId;
  }

  /** Grok's result reply, written in the thread and delivered to the relay. */
  async grokResult(rootId: string) {
    const id = this.linear.add(resultBody(REQ.requestId, rootId), rootId);
    expect(await this.deliver({ id, parentId: rootId, body: resultBody(REQ.requestId, rootId) }, this.now)).toEqual({ outcome: "result_confirmed" });
    return id;
  }
}

const diff = (a: Counters, b: Counters): Counters => ({
  signalHttp: b.signalHttp - a.signalHttp,
  wakes: b.wakes - a.wakes,
  linearReads: b.linearReads - a.linearReads,
  linearWrites: b.linearWrites - a.linearWrites,
  reports: b.reports - a.reports,
});

describe("D1. stage 3: 5 min idle -> one step -> processed within 5 min -> 5 min idle", () => {
  it("idle: 0 AI, 0 Linear; step: wake, reply and report once each; same value again: 0 more", async () => {
    const { stub } = isolated("stage3");
    const sim = new Stage3(stub);

    // Setup (not part of the idle windows): hook baseline, then the user's request.
    await sim.tick();
    expect(sim.decisions.at(-1)!.decision).toEqual({ action: "quiet", reason: "baseline" });
    sim.now += MIN;
    const rootId = await sim.userRequest();
    expect((await stub.dispatchSnapshot()).requests[0]!.status).toBe("acknowledged");
    sim.now = T0;

    // Window 1: 5 minutes idle.
    const c0 = sim.counters();
    await sim.ticksFor(5);
    const idle1 = diff(c0, sim.counters());
    expect(idle1).toEqual({ signalHttp: 5, wakes: 0, linearReads: 0, linearWrites: 0, reports: 0 });

    // The one sequence step: Grok's result at T0 + 5 min + 10 s.
    sim.now = T0 + 5 * MIN + 10_000;
    const stepAt = sim.now;
    const resultId = await sim.grokResult(rootId);
    expect((await stub.dispatchSnapshot()).seq).toBe(1);

    // Window 2: the next ticks pick it up.
    sim.now = T0 + 6 * MIN;
    const c1 = sim.counters();
    await sim.ticksFor(5);
    const active = diff(c1, sim.counters());
    expect(active).toEqual({ signalHttp: 5, wakes: 1, linearReads: 1, linearWrites: 1, reports: 1 });
    const wake = sim.decisions.find((d) => d.decision.action === "wake")!;
    expect(wake.at - stepAt).toBeLessThan(5 * MIN);
    const ledger = sim.muse.ledger;
    expect(ledger.processed).toBe(1);
    expect(ledger.entries[0]).toMatchObject({ status: "reported", resultCommentId: resultId, report: { messageRef: "msg-1" } });
    expect(ledger.entries[0]!.report!.at - stepAt).toBeLessThan(5 * MIN);
    expect(sim.muse.reports).toEqual([{ conversationRef: CONVERSATION, text: expect.stringContaining(REQ.requestId) }]);

    // Muse's own reply reached the relay, was recorded, and did not move the sequence.
    expect((await stub.dispatchSnapshot()).seq).toBe(1);
    const confirmations = await tableRows(stub, `SELECT request_id, comment_id FROM intake_receipts WHERE reason = 'confirmation_reply'`);
    expect(confirmations).toEqual([{ request_id: REQ.requestId, comment_id: ledger.entries[0]!.confirmReplyId }]);

    // Window 3: the same value for 5 more minutes.
    const c2 = sim.counters();
    await sim.ticksFor(5);
    expect(diff(c2, sim.counters())).toEqual({ signalHttp: 5, wakes: 0, linearReads: 0, linearWrites: 0, reports: 0 });

    // Totals and the relay's own count of served reads (setup tick + 15).
    expect(sim.counters()).toEqual({ signalHttp: 16, wakes: 1, linearReads: 1, linearWrites: 1, reports: 1 });
    const served = await stub.signalReadCounts();
    expect(served.reduce((n, r) => n + r.served, 0)).toBe(16);
    expect(served.every((r) => r.served === 1)).toBe(true);
    // Only one decision woke anything.
    expect(sim.decisions.filter((d) => d.decision.action === "wake")).toHaveLength(1);
  });
});

describe("D2. stage 3 variants", () => {
  it("a restart between ticks (state read back from storage) overwrites nothing and wakes nobody", async () => {
    const { stub } = isolated("restart");
    const sim = new Stage3(stub);
    await sim.tick();
    sim.now += MIN;
    const rootId = await sim.userRequest();
    sim.now += 10_000;
    await sim.grokResult(rootId);
    await sim.ticksFor(1);
    const hookBefore = sim.muse.hookText;
    const ledgerBefore = sim.muse.ledgerText;
    // A restarted hook gets only what was stored.
    const restarted = new Stage3(stub);
    restarted.now = sim.now;
    restarted.muse.hookText = hookBefore;
    restarted.muse.ledgerText = ledgerBefore;
    await restarted.ticksFor(5);
    expect(restarted.counters()).toEqual({ signalHttp: 5, wakes: 0, linearReads: 0, linearWrites: 0, reports: 0 });
    expect(restarted.muse.ledgerText).toBe(ledgerBefore);
    expect(restarted.muse.hook.seen).toBe(1);
  });

  it("a wake whose run dies: seen=1, processed=0 kept, no second wake in this scope (recovery is AGE-34)", async () => {
    const { stub } = isolated("crash");
    const sim = new Stage3(stub);
    await sim.tick();
    sim.now += MIN;
    const rootId = await sim.userRequest();
    sim.now += 10_000;
    await sim.grokResult(rootId);
    sim.crashNextRun = true;
    await sim.ticksFor(15);
    expect(sim.counters()).toMatchObject({ wakes: 1, linearReads: 0, linearWrites: 0, reports: 0 });
    expect(sim.muse.hook).toMatchObject({ seen: 1, baseline: 0, attempt: { seq: 1, n: 1 } });
    expect(sim.muse.ledger.processed).toBeNull();
    expect(sim.muse.ledger.entries[0]!.status).toBe("awaiting_result");
    expect(sim.decisions.slice(2).every((d) => d.decision.action === "quiet" && d.decision.reason === "in_flight")).toBe(true);
  });

  it("someone else draining the signal limit: the hook gets 429, keeps its values and catches up later", async () => {
    const { stub } = isolated("limit");
    const sim = new Stage3(stub);
    await sim.tick();
    sim.now += MIN;
    const rootId = await sim.userRequest();
    sim.now += 10_000;
    await sim.grokResult(rootId);
    // Another client reads the public URL many times at this instant.
    for (let i = 0; i < SIGNAL_BURST + 2; i++) await stub.readSignal(sim.now);
    await sim.tick();
    expect(sim.decisions.at(-1)!.decision).toEqual({ action: "quiet", reason: "retry_later" });
    expect(sim.muse.hook.seen).toBe(0);
    expect(sim.muse.hook.retryAt).not.toBeNull();
    sim.now += MIN;
    await sim.ticksFor(2);
    expect(sim.counters()).toMatchObject({ wakes: 1, linearWrites: 1, reports: 1 });
  });
});

// ---------------------------------------------------------------------------
// E. Review fixes F1-F5 (each test reproduces the failing condition)
// ---------------------------------------------------------------------------

const confirmation = (lines: { header?: string; requestId?: string | null; resultId?: string | null }, resultId: string) =>
  [
    lines.header ?? "[Muse | 공동 COO · PM | PM 확인 · 요청 R-0033-0001]",
    ...(lines.requestId === null ? [] : [`요청 ID: ${lines.requestId ?? "R-0033-0001"}`]),
    ...(lines.resultId === null ? [] : [`결과 댓글 ID: ${lines.resultId ?? resultId}`]),
    "확인: synthetic",
  ].join("\n");

describe("E1 (F1). no valid result yet: processed stays, no second wake", () => {
  it("leaves processed and the entry as they were and records no_result_yet", async () => {
    const { muse, linear } = museWith([entry()]);
    const out = await runMuse(8, muse.deps());
    expect(out).toEqual({ outcome: "no_result_yet" });
    expect(muse.ledger).toMatchObject({ processed: 7, finished: { seq: 8, n: 1, outcome: "no_result_yet" } });
    expect(muse.ledger.entries[0]!.status).toBe("awaiting_result");
    expect([linear.reads, linear.writes, muse.reports.length]).toEqual([1, 0, 0]);
    // The hook keeps seen > processed and does not wake the same sequence again.
    const step = hookStep(muse.hook, ok(8), ledgerView(muse.ledger), T0 + MIN);
    expect(step.decision).toEqual({ action: "quiet", reason: "already_attempted" });
    expect(step.state.seen).toBe(8);
  });

  it("stage 3 with a late Linear read: 1 wake, 1 read, then 0 more for 10 minutes; seen 1 > processed", async () => {
    const { stub } = isolated("late");
    const sim = new Stage3(stub);
    await sim.tick();
    sim.now += MIN;
    const rootId = await sim.userRequest();
    sim.now += 10_000;
    // The relay has the result (sequence 0 -> 1) but Muse's Linear read does not show it yet.
    const body = resultBody(REQ.requestId, rootId);
    expect(await sim.deliver({ id: newId(), parentId: rootId, body }, sim.now)).toEqual({ outcome: "result_confirmed" });
    await sim.ticksFor(5);
    expect(sim.counters()).toMatchObject({ wakes: 1, linearReads: 1, linearWrites: 0, reports: 0 });
    sim.linear.add(body, rootId); // now visible, but nothing wakes Muse for it in this scope
    await sim.ticksFor(10);
    expect(sim.counters()).toMatchObject({ wakes: 1, linearReads: 1, linearWrites: 0, reports: 0 });
    expect(sim.muse.hook.seen).toBe(1);
    expect(sim.muse.ledger.processed).toBeNull();
    expect(sim.muse.ledger.finished).toMatchObject({ seq: 1, outcome: "no_result_yet" });
  });

  it("a result for one entry still moves processed when another entry has none yet", async () => {
    const { muse, linear } = museWith([entry(), entry({ requestId: "R-0033-0002", rootCommentId: "00000000-0000-4000-8000-000000003302" })]);
    linear.add(resultBody("R-0033-0001", ROOT));
    expect(await runMuse(8, muse.deps())).toMatchObject({ outcome: "processed", reported: ["R-0033-0001"] });
    expect(muse.ledger.processed).toBe(8);
    expect(muse.ledger.entries[1]!.status).toBe("awaiting_result");
  });
});

describe("E2 (F2). an existing confirmation is reused only when all four IDs match", () => {
  it("parses the confirmation body", () => {
    const rid = "00000000-0000-4000-8000-00000000r001".replace("r", "e");
    expect(parseConfirmationComment(confirmation({}, rid))).toEqual({ headerRequestId: "R-0033-0001", requestId: "R-0033-0001", resultCommentId: rid });
    expect(parseConfirmationComment(confirmation({ requestId: null }, rid))).toBeNull();
    expect(parseConfirmationComment(confirmation({ resultId: null }, rid))).toBeNull();
    expect(parseConfirmationComment("[Grok Bot | 공동 COO | 검토 결과 · 요청 R-0033-0001]")).toBeNull();
  });

  it.each([
    ["body request ID differs", { requestId: "R-0033-0009" }],
    ["body request ID missing", { requestId: null }],
    ["result ID differs", { resultId: "00000000-0000-4000-8000-0000000033ee" }],
    ["result ID missing", { resultId: null }],
  ])("%s: not reused, no new write, entry stopped, no report", async (_label, lines) => {
    const { muse, linear } = museWith([entry()]);
    const resultId = linear.add(resultBody("R-0033-0001", ROOT));
    linear.add(confirmation(lines, resultId));
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ outcome: "processed", replied: [], reported: [], stopped: ["R-0033-0001"] });
    expect([linear.writes, muse.reports.length]).toEqual([0, 0]);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "stopped", note: "confirmation_mismatch", confirmReplyId: null });
  });

  it("a confirmation under another parent is not in this thread and is ignored", async () => {
    const { muse, linear } = museWith([entry()]);
    const resultId = linear.add(resultBody("R-0033-0001", ROOT));
    linear.add(confirmation({}, resultId), "00000000-0000-4000-8000-0000000033fd");
    await runMuse(8, muse.deps());
    expect(linear.writes).toBe(1);
    expect(muse.ledger.entries[0]!.status).toBe("reported");
  });

  it("a fully matching confirmation is reused", async () => {
    const { muse, linear } = museWith([entry()]);
    const resultId = linear.add(resultBody("R-0033-0001", ROOT));
    const existing = linear.add(confirmation({}, resultId));
    await runMuse(8, muse.deps());
    expect(linear.writes).toBe(0);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "reported", confirmReplyId: existing, resultCommentId: resultId });
  });

  it("lost write answer and the reply is not visible on the re-read: never written twice, entry stopped", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    const port = linear.port();
    const deps = muse.deps();
    deps.linear = { listReplies: port.listReplies, postReply: async () => { linear.writes++; throw new Error("connection reset"); } };
    const out = await runMuse(8, deps);
    expect(out).toMatchObject({ outcome: "processed", replied: [], reported: [], stopped: ["R-0033-0001"] });
    expect(muse.ledger.entries[0]).toMatchObject({ status: "stopped", note: "confirm_write_unknown" });
    expect([linear.writes, muse.reports.length]).toEqual([1, 0]);
  });

  it("lost write answer and the re-read fails: the entry stays stopped, so a later wake does not write again", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    const port = linear.port();
    const deps = muse.deps();
    let reads = 0;
    deps.linear = {
      listReplies: async (i, r) => {
        if (++reads === 2) throw new LinearUnavailableError(503);
        return port.listReplies(i, r);
      },
      postReply: async () => { linear.writes++; throw new Error("connection reset"); },
    };
    expect(await runMuse(8, deps)).toEqual({ outcome: "linear_unavailable", status: 503 });
    expect(muse.ledger.entries[0]).toMatchObject({ status: "stopped", note: "confirm_write_unknown" });
    muse.hook = hook({ seen: 9, baseline: 7, attempt: { seq: 9, n: 1, startedAt: T0 } });
    await runMuse(9, muse.deps());
    expect([linear.writes, muse.reports.length]).toEqual([1, 0]);
  });
});

describe("E3 (F3). a run cut off after checkpoint 1 does not lose the report", () => {
  it("checkpoint 2 fails: the rerun keeps the reply, reports once, then finishes", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    muse.failSaveAt = 2; // checkpoint 1 saved, checkpoint 2 lost
    await expect(runMuse(8, muse.deps())).rejects.toThrow("ledger save failed");
    expect(muse.ledger).toMatchObject({ processed: 7, finished: null });
    const replyId = muse.ledger.entries[0]!.confirmReplyId;
    expect(muse.ledger.entries[0]).toMatchObject({ status: "report_pending", note: null, report: null });

    muse.failSaveAt = null;
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ outcome: "processed", replied: [], reported: ["R-0033-0001"] });
    expect([linear.writes, muse.reports.length]).toEqual([1, 1]);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "reported", confirmReplyId: replyId });
    expect(muse.ledger.processed).toBe(8);
  });

  it("a report that may have been sent (report_in_progress) is never sent again", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT));
    muse.failSaveAt = 4; // c1, c2, report marked started, then the evidence save is lost
    await expect(runMuse(8, muse.deps())).rejects.toThrow("ledger save failed");
    expect(muse.reports).toHaveLength(1);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "report_pending", note: "report_in_progress", report: null });
    muse.failSaveAt = null;
    muse.hook = hook({ seen: 9, baseline: 7, attempt: { seq: 9, n: 1, startedAt: T0 } });
    const out = await runMuse(9, muse.deps());
    expect(out).toMatchObject({ reported: [], replied: [] });
    expect([linear.writes, muse.reports.length]).toEqual([1, 1]);
    expect(muse.ledger.entries[0]!.note).toBe("report_in_progress");
  });

  it("on resume the result is checked again: if the thread now has two results, no report", async () => {
    const { muse, linear } = museWith([entry()]);
    linear.add(resultBody("R-0033-0001", ROOT, "first"));
    muse.failSaveAt = 2;
    await expect(runMuse(8, muse.deps())).rejects.toThrow();
    linear.add(resultBody("R-0033-0001", ROOT, "second"));
    muse.failSaveAt = null;
    const out = await runMuse(8, muse.deps());
    expect(out).toMatchObject({ reported: [], stopped: ["R-0033-0001"] });
    expect(muse.reports).toHaveLength(0);
    expect(muse.ledger.entries[0]).toMatchObject({ status: "stopped", note: "duplicate_results" });
  });
});

describe("E4 (F4). a halted hook never wakes, even if hookStep is called directly", () => {
  it.each([ok(99), ok(8), ok(0), { kind: "retry" as const, status: 429 as const, retryAfterMs: 1000 }])("keeps the halt for %j", (reading) => {
    const s = hook({ seen: 8, baseline: 7, halted: "sequence_decreased", lastGoodAt: T0 - MIN });
    const r = hookStep(s, reading, view(), T0);
    expect(r).toEqual({ state: s, decision: { action: "quiet", reason: "halted" } });
  });
});

describe("E5 (F5). no first-conversation reference: no report anywhere", () => {
  it.each(["", "   ", undefined])("conversationRef %j: report not called, pending with a reason", async (ref) => {
    const e = entry();
    if (ref === undefined) delete (e as Partial<LedgerEntry>).conversationRef;
    else e.conversationRef = ref;
    const { muse, linear } = museWith([e]);
    linear.add(resultBody("R-0033-0001", ROOT));
    let calls = 0;
    const deps = muse.deps();
    const report = deps.report;
    deps.report = async (c, t) => { calls++; return report(c, t); };
    const out = await runMuse(8, deps);
    expect(calls).toBe(0);
    expect(out).toMatchObject({ outcome: "processed", replied: ["R-0033-0001"], reported: [], reportFailed: ["R-0033-0001"] });
    expect(muse.ledger.entries[0]).toMatchObject({ status: "report_pending", note: "no_conversation_ref", report: null });
    expect(muse.ledger.processed).toBe(8);
  });
});
