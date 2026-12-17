import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MOCK_GROK_CONNECTION } from "../src/bots/mock-grok";
import { OBSERVATION_WINDOW_MS, type DispatchSender, type SendOutcome } from "../src/dispatch";
import worker from "../src/index";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID, MOCK_OTHER_ALLOWED_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { handleMuseSignal } from "../src/muse-signal";
import { RelayStore, type DispatchDeps } from "../src/relay-store";
import { takeBlockedAttempts } from "./setup";

// AGE-30: stage 0 mock integration test.
//
// Every scenario runs the real path end to end: a signed Linear delivery
// goes through handleLinearEvent into the RelayStore Durable Object, the
// send step (dispatchDue, or alarm() itself) claims the send right, and the
// reference goes through the per-bot routing and the Grok adapter
// (RelayStore.mockSender). Only the HTTP transport is replaced: it records
// the request in SQLite and answers locally. Results come back through the
// same intake, and the sequence is read through GET /v1/muse/signal's
// handler. Every value is synthetic; no test makes a network request (the
// guard in test/setup.ts fails any test that tries).

const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_COMMENT_ID = "00000000-0000-4000-8000-000000000002";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const R2 = "00000000-0000-4000-8000-0000000000e2";
const OUT_OF_SCOPE_ISSUE_ID = "00000000-0000-4000-8000-0000000000ff";
const EVENTS_URL = "http://relay.test/v1/linear/events";
const SIGNAL_URL = "http://relay.test/v1/muse/signal";
const RESULT_TEXT = "Check that color and sort order stay after the price filter is cleared.";

type Body = Record<string, unknown>;
type Json = { outcome?: string; reason?: string; error?: string };

let counter = 0;
function freshStore(label: string) {
  // DO storage is shared by the whole run, so each scenario gets its own object.
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`age30-${label}-${++counter}`));
}
type Stub = ReturnType<typeof freshStore>;

/** A Linear Comment webhook body. `sentAt` is webhookTimestamp; `writtenAt` is createdAt. */
function commentEvent(sentAt: number, data: Body = {}, extra: Body & { writtenAt?: number } = {}): Body {
  const { writtenAt, ...rest } = extra;
  return {
    action: "create",
    type: "Comment",
    createdAt: new Date(writtenAt ?? sentAt).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: sentAt,
    data: { id: COMMENT_ID, issueId: MOCK_ISSUE_ID, body: renderRequestComment(REQUEST), ...data },
    ...rest,
  };
}

function resultBody(): string {
  return [
    `[Grok Bot | 공동 COO | 검토 결과 · 요청 ${REQUEST.requestId}]`,
    `요청 ID: ${REQUEST.requestId}`,
    `원댓글 ID: ${COMMENT_ID}`,
    "상태: 완료",
    `검토 결과: ${RESULT_TEXT}`,
  ].join("\n");
}

/** A result reply under the request comment, written at `writtenAt` and delivered at `sentAt`. */
function resultEvent(id: string, sentAt: number, writtenAt = sentAt): Body {
  return commentEvent(sentAt, { id, parentId: COMMENT_ID, body: resultBody() }, { writtenAt });
}

interface DeliverOptions {
  now?: number;
  deliveryId?: string;
  /** Changes the raw bytes after they were signed. */
  tamper?: (raw: string) => string;
  signWith?: string;
  /** Overrides the signature header; null leaves it out. */
  signature?: string | null;
  storeTimeoutMs?: number;
}

/** Every response body seen in this file, checked for leaked values in case 6. */
const seenResponses: string[] = [];

async function deliver(event: Body, store: IntakeStore, opts: DeliverOptions = {}) {
  const signedRaw = JSON.stringify(event);
  const signature =
    opts.signature === undefined ? await signLinearBody(signedRaw, opts.signWith ?? CONFIG.signingSecret) : opts.signature;
  const raw = opts.tamper ? opts.tamper(signedRaw) : signedRaw;
  const headers = new Headers({ "linear-delivery": opts.deliveryId ?? crypto.randomUUID() });
  if (signature !== null) headers.set("linear-signature", signature);
  const res = await handleLinearEvent(new Request(EVENTS_URL, { method: "POST", headers, body: raw }), {
    config: CONFIG,
    store,
    now: () => opts.now ?? (event.webhookTimestamp as number),
    storeTimeoutMs: opts.storeTimeoutMs,
  });
  const text = await res.text();
  seenResponses.push(text);
  return { status: res.status, body: JSON.parse(text) as Json };
}

const registered = (id: string) => CONFIG.requests.find((r) => r.requestId === id);

type Answer = () => Response;
const answerWith = (status: number): Answer => () => new Response(null, { status });

/**
 * One pass of the send step through the real routing and Grok adapter. The
 * transport records the request and answers with `answer` (200 by default).
 */
function dispatch(store: Stub, now: number, opts: { answer?: Answer; lookup?: DispatchDeps["lookup"]; sendTimeoutMs?: number } = {}) {
  return runInDurableObject(store, (inst: RelayStore) =>
    inst.dispatchDue({
      sender: inst.mockSender(() => now, opts.answer),
      lookup: opts.lookup ?? registered,
      now: () => now,
      sendTimeoutMs: opts.sendTimeoutMs,
    }),
  );
}

/** Reads the public sequence through the GET /v1/muse/signal handler. */
async function readSignal(store: Stub, now: number): Promise<number> {
  const res = await handleMuseSignal(new Request(SIGNAL_URL), { readSignal: (n) => store.readSignal(n) }, () => now);
  expect(res.status).toBe(200);
  const text = await res.text();
  seenResponses.push(text);
  const body = JSON.parse(text) as { v: number; seq: number };
  expect(Object.keys(body).sort()).toEqual(["seq", "v"]);
  return body.seq;
}

async function setSeq(store: Stub, seq: number) {
  await runInDurableObject(store, (_i: RelayStore, state) => {
    state.storage.sql.exec(`UPDATE result_signal SET seq = ? WHERE id = 1`, seq);
  });
}

async function accept(store: Stub, at = T0) {
  expect(await deliver(commentEvent(at), store, { deliveryId: "dlv-request" })).toEqual({
    status: 200,
    body: { outcome: "accepted" },
  });
}

async function snapshot(store: Stub) {
  const snap = await store.dispatchSnapshot();
  return { ...snap, request: snap.requests[0] };
}

type Internals = { env: Env; inFlight: Set<string> };
const internals = (inst: RelayStore) => inst as unknown as Internals;

/** A gate a sender can wait on, created inside the Durable Object. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open: () => open() };
}

/** Every row of every table of a store, as JSON text. */
async function dumpStorage(store: Stub): Promise<string> {
  return runInDurableObject(store, (_i: RelayStore, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .toArray()
      .map((t) => t.name)
      .filter((n) => !n.startsWith("sqlite_") && !n.startsWith("_cf_"));
    return JSON.stringify(tables.map((t) => [t, state.storage.sql.exec(`SELECT * FROM "${t}"`).toArray()]));
  });
}

// ---------------------------------------------------------------------------
// 1. Authentication, time window, scope, edits and deletes, another root comment
// ---------------------------------------------------------------------------

describe("case 1: only a signed, fresh, in-scope, first request comment creates one send", () => {
  const tampers: [string, DeliverOptions][] = [
    ["body changed after signing", { tamper: (raw) => raw.replace(REQUEST.requestId, "R-0000-0009") }],
    ["one hex digit of the signature flipped", { signature: "0".repeat(64) }],
    ["signed with another secret", { signWith: "another-fake-secret-not-the-fixture" }],
    ["signature header missing", { signature: null }],
  ];

  it.each(tampers)("tampered (%s): 401, nothing saved, mock send 0", async (_label, opts) => {
    const store = freshStore("tamper");
    const res = await deliver(commentEvent(T0), store, opts);
    expect(res).toEqual({ status: 401, body: { error: "invalid_signature" } });
    expect(await store.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });
    await dispatch(store, T0);
    expect((await store.dispatchSnapshot()).mockSends).toEqual([]);
  });

  it.each([
    ["+60,000 ms (event older)", 60_000, 200, 1],
    ["-60,000 ms (event newer)", -60_000, 200, 1],
    ["+60,001 ms (event older)", 60_001, 401, 0],
    ["-60,001 ms (event newer)", -60_001, 401, 0],
  ])("receive time minus webhookTimestamp %s -> %i, mock send %i", async (_label, skew, status, sends) => {
    const store = freshStore("skew");
    const res = await deliver(commentEvent(T0), store, { now: T0 + skew });
    expect(res.status).toBe(status);
    if (status === 401) expect(res.body).toEqual({ error: "stale_timestamp" });
    await dispatch(store, T0 + skew + 1_000);
    const snap = await snapshot(store);
    expect(snap.mockSends).toHaveLength(sends);
    expect(snap.requests).toHaveLength(sends);
  });

  it.each([
    ["an issue outside the allowed list", OUT_OF_SCOPE_ISSUE_ID, { outcome: "ignored", reason: "issue_not_allowed" }],
    ["an allowed issue the request is not registered on", MOCK_OTHER_ALLOWED_ISSUE_ID, { outcome: "held", reason: "issue_mismatch" }],
  ])("request on %s: no request saved, mock send 0", async (_label, issueId, expected) => {
    const store = freshStore("scope");
    const res = await deliver(commentEvent(T0, { issueId }), store);
    expect(res).toEqual({ status: 200, body: expected });
    await dispatch(store, T0 + 1_000);
    const snap = await snapshot(store);
    expect(snap.requests).toEqual([]);
    expect(snap.mockSends).toEqual([]);
  });

  it.each(["update", "remove"])("action=%s before and after the request: ignored, still exactly one send", async (action) => {
    const store = freshStore(`edit-${action}`);
    // Before the request exists: nothing is created.
    expect((await deliver(commentEvent(T0, {}, { action }), store)).body).toEqual({ outcome: "ignored", reason: "not_create" });
    expect((await store.intakeSnapshot()).requests).toEqual([]);

    await accept(store, T0 + 1_000);
    await dispatch(store, T0 + 2_000);
    // After it was sent: an edit with changed text, or a delete, starts nothing.
    const edited = commentEvent(T0 + 3_000, { body: `${renderRequestComment(REQUEST)} (edited)` }, { action });
    expect((await deliver(edited, store)).body).toEqual({ outcome: "ignored", reason: "not_create" });
    await dispatch(store, T0 + 4_000);
    const snap = await snapshot(store);
    expect(snap.mockSends).toHaveLength(1);
    expect(snap.request).toMatchObject({ status: "acknowledged" });
  });

  it("the same request ID in another root comment, before and after the send: held, the first comment stays, one send", async () => {
    const store = freshStore("other-root");
    await accept(store);
    const other = commentEvent(T0 + 1_000, { id: OTHER_COMMENT_ID });
    expect((await deliver(other, store)).body).toEqual({ outcome: "held", reason: "conflicting_comment" });
    await dispatch(store, T0 + 2_000);
    expect((await deliver(commentEvent(T0 + 3_000, { id: OTHER_COMMENT_ID }), store)).body).toEqual({
      outcome: "held",
      reason: "conflicting_comment",
    });
    await dispatch(store, T0 + 4_000);
    const snap = await snapshot(store);
    expect((await store.intakeSnapshot()).requests.map((r) => [r.commentId, r.rootId])).toEqual([[COMMENT_ID, COMMENT_ID]]);
    expect(snap.mockSends).toHaveLength(1);
    const [wire] = await store.mockSendRequests();
    expect(wire!.body).toMatchObject({ comment_id: COMMENT_ID, thread_root_id: COMMENT_ID });
  });

  it("two root comments with the same request ID at once: exactly one is fixed, one send", async () => {
    const store = freshStore("race");
    const results = await Promise.all([
      deliver(commentEvent(T0), store),
      deliver(commentEvent(T0, { id: OTHER_COMMENT_ID }), store),
      deliver(commentEvent(T0), store),
    ]);
    const outcomes = results.map((r) => r.body.outcome);
    expect(outcomes.filter((o) => o === "accepted")).toHaveLength(1);
    await dispatch(store, T0 + 1_000);
    const snap = await snapshot(store);
    expect(snap.requests).toHaveLength(1);
    expect(snap.mockSends).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. First save fails with 503, then a retry 61 s later
// ---------------------------------------------------------------------------

/** A store whose first claim fails before writing anything. */
function failingOnce(inner: Stub): IntakeStore {
  let failed = false;
  return {
    claim: (c) => {
      if (!failed) {
        failed = true;
        return Promise.reject(new Error("simulated storage failure"));
      }
      return inner.claim(c);
    },
    recordReceipt: (r) => inner.recordReceipt(r),
    submitResult: (r) => inner.submitResult(r),
  };
}

describe("case 2: 503 on the first save, then the same comment 61 s later", () => {
  const LATER = T0 + 61_000;
  it.each([
    { time: "kept", id: "kept", refresh: false, newId: false, status: 401, sends: 0 },
    { time: "kept", id: "replaced", refresh: false, newId: true, status: 401, sends: 0 },
    { time: "updated (re-signed)", id: "kept", refresh: true, newId: false, status: 200, sends: 1 },
    { time: "updated (re-signed)", id: "replaced", refresh: true, newId: true, status: 200, sends: 1 },
  ])("body time $time, delivery ID $id -> $status, mock send $sends", async ({ refresh, newId, status, sends }) => {
    const inner = freshStore("retry61");
    const store = failingOnce(inner);

    const first = await deliver(commentEvent(T0), store, { deliveryId: "dlv-first" });
    expect(first).toEqual({ status: 503, body: { error: "store_unavailable" } });
    expect(await inner.intakeSnapshot()).toEqual({ requests: [], reservations: [], receipts: [] });

    // An updated time changes the body, which deliver() signs again. The
    // comment's own createdAt stays T0 either way.
    const retryEvent = commentEvent(refresh ? LATER : T0, {}, { writtenAt: T0 });
    const retry = await deliver(retryEvent, store, { deliveryId: newId ? "dlv-retry" : "dlv-first", now: LATER });
    expect(retry.status).toBe(status);
    expect(retry.body).toEqual(status === 200 ? { outcome: "accepted" } : { error: "stale_timestamp" });

    // Later Linear retries (1 h, 6 h) with fresh time and ID add nothing.
    if (status === 200) {
      const again = await deliver(commentEvent(LATER + 3_600_000, {}, { writtenAt: T0 }), store);
      expect(again.body).toEqual({ outcome: "duplicate" });
    }

    await dispatch(inner, LATER + 1_000);
    await dispatch(inner, LATER + 2_000);
    const snap = await snapshot(inner);
    expect(snap.requests).toHaveLength(sends);
    expect(snap.mockSends).toHaveLength(sends);
    if (sends === 1) expect(snap.request!.status).toBe("acknowledged");
  });

  it("first save committed but its answer was lost (timeout -> 503): the retry is a duplicate, one send", async () => {
    const inner = freshStore("lost-ack");
    // The save completes after the intake has already answered 503.
    const slow: IntakeStore = {
      claim: async (c) => {
        await new Promise((r) => setTimeout(r, 30));
        return inner.claim(c);
      },
      recordReceipt: (r) => inner.recordReceipt(r),
    };
    const first = await deliver(commentEvent(T0), slow, { storeTimeoutMs: 5 });
    expect(first.status).toBe(503);
    await new Promise((r) => setTimeout(r, 60));
    expect((await inner.intakeSnapshot()).reservations).toHaveLength(1);

    const retry = await deliver(commentEvent(T0 + 61_000, {}, { writtenAt: T0 }), inner);
    expect(retry.body).toEqual({ outcome: "duplicate" });
    expect((await inner.intakeSnapshot()).reservations).toHaveLength(1);
    await dispatch(inner, T0 + 62_000);
    await dispatch(inner, T0 + 63_000);
    expect((await inner.dispatchSnapshot()).mockSends).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Concurrent alarms, missed reservation, result first, lost answer
// ---------------------------------------------------------------------------

describe("case 3: at most one mock send under concurrency and failures", () => {
  it("five concurrent send passes: one send", async () => {
    const store = freshStore("concurrent");
    await accept(store);
    const sent = await runInDurableObject(store, async (inst: RelayStore) => {
      const deps: DispatchDeps = { sender: inst.mockSender(() => T0), lookup: registered, now: () => T0 };
      const reports = await Promise.all(Array.from({ length: 5 }, () => inst.dispatchDue(deps)));
      return reports.map((r) => r.sent.length);
    });
    expect(sent.sort()).toEqual([0, 0, 0, 0, 1]);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("three concurrent alarm() runs with sending on (the real alarm handler): one send", async () => {
    const store = freshStore("alarms");
    // Real clock: alarm() uses Date.now and the fixture registration.
    await accept(store, Date.now());
    await runInDurableObject(store, async (inst: RelayStore, state) => {
      internals(inst).env = { ...env, RELAY_DISPATCH: "mock" } as Env;
      await Promise.all([inst.alarm(), inst.alarm(), inst.alarm()]);
      await inst.alarm();
      await state.storage.deleteAlarm();
    });
    const snap = await snapshot(store);
    expect(snap.mockSends).toHaveLength(1);
    expect(snap.request!.status).toBe("acknowledged");
  });

  it("missed reservation while pending: the send step restores it and sends once", async () => {
    const store = freshStore("missed");
    await accept(store);
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    const report = await dispatch(store, T0 + 1_000);
    expect(report.changed).toContainEqual({ requestId: REQUEST.requestId, status: "pending", reason: "reservation_restored" });
    expect(report.sent).toEqual([REQUEST.requestId]);
    expect((await deliver(commentEvent(T0 + 2_000, {}, { writtenAt: T0 }), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 3_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("missed reservation restored by a redelivery of the comment: one send", async () => {
    const store = freshStore("missed-redelivery");
    await accept(store);
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    const again = await deliver(commentEvent(T0 + 60_000, {}, { writtenAt: T0 }), store);
    expect(again.body).toEqual({ outcome: "accepted", reason: "reservation_restored" });
    await dispatch(store, T0 + 61_000);
    await dispatch(store, T0 + 62_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("reservation missing after a send attempt: needs_check, never sent again", async () => {
    const store = freshStore("missed-after-attempt");
    await accept(store);
    await dispatch(store, T0 + 1_000);
    // Simulate a broken row: back to pending with no reservation.
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`UPDATE intake_requests SET status = 'pending'`);
    });
    await dispatch(store, T0 + 2_000);
    expect((await deliver(commentEvent(T0 + 3_000, {}, { writtenAt: T0 }), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 4_000);
    const snap = await snapshot(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: "reservation_missing_after_attempt" });
    expect(snap.mockSends).toHaveLength(1);
  });

  it("result arrives before the send call answers: confirmed, the late 200 changes nothing, one send", async () => {
    const store = freshStore("result-first");
    await accept(store);
    await setSeq(store, 41);
    const outcome = await runInDurableObject(store, async (inst: RelayStore) => {
      const g = gate();
      const recorded = gate();
      const mock = inst.mockSender(() => T0 + 1_000);
      const slow: DispatchSender = {
        async send(ref) {
          const out = await mock.send(ref); // the request reaches the recording transport
          recorded.open();
          await g.opened; // its answer is still on the way
          return out;
        },
      };
      const run = inst.dispatchDue({ sender: slow, lookup: registered, now: () => T0 + 1_000 });
      await recorded.opened;
      const direct: IntakeStore = {
        claim: (c) => inst.claim(c),
        recordReceipt: (r) => inst.recordReceipt(r),
        submitResult: (r) => inst.submitResult(r),
      };
      const res = await deliver(resultEvent(R1, T0 + 2_000), direct);
      g.open();
      await run;
      return res.body;
    });
    expect(outcome).toEqual({ outcome: "result_confirmed" });
    await dispatch(store, T0 + 3_000);
    const snap = await snapshot(store);
    expect(snap.seq).toBe(42);
    expect(snap.request).toMatchObject({ status: "result_confirmed", firstResultId: R1, resultSeq: 42 });
    expect(snap.attempts.map((a) => [a.outcome, a.late])).toEqual([["acknowledged", true]]);
    expect(snap.mockSends).toHaveLength(1);
  });

  it("result for a request that was never sent: held result_before_send, mock send 0", async () => {
    const store = freshStore("result-before-send");
    await accept(store);
    expect((await deliver(resultEvent(R1, T0 + 1_000), store)).body).toEqual({ outcome: "held", reason: "result_before_send" });
    await dispatch(store, T0 + 2_000);
    const snap = await snapshot(store);
    expect(snap.mockSends).toEqual([]);
    expect(snap.seq).toBe(0);
  });

  it.each([
    ["the answer is lost after the request arrived", { answer: (): Response => { throw new Error("simulated reset"); } }, "send_failed"],
    ["the answer never comes (timeout)", { hang: true }, "send_timeout"],
    ["an unexpected 202", { answer: answerWith(202) }, "unexpected_status_202"],
  ] as const)("%s: needs_check, no resend on later passes or redeliveries", async (_label, mode, reason) => {
    const store = freshStore("lost");
    await accept(store);
    if ("hang" in mode) {
      await runInDurableObject(store, (inst: RelayStore) => {
        const mock = inst.mockSender(() => T0 + 1_000);
        const hang: DispatchSender = {
          async send(ref) {
            await mock.send(ref);
            return new Promise<SendOutcome>(() => {});
          },
        };
        return inst.dispatchDue({ sender: hang, lookup: registered, now: () => T0 + 1_000, sendTimeoutMs: 20 });
      });
    } else {
      await dispatch(store, T0 + 1_000, { answer: mode.answer });
    }
    for (const at of [T0 + 60_000, T0 + 3_600_000]) {
      expect((await deliver(commentEvent(at, {}, { writtenAt: T0 }), store)).body).toEqual({ outcome: "duplicate" });
      await dispatch(store, at + 1_000);
    }
    const snap = await snapshot(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: reason });
    expect(snap.mockSends).toHaveLength(1);
  });

  it("restart while sending (live mark lost): needs_check send_interrupted, late answer ignored, one send", async () => {
    const store = freshStore("restart");
    await accept(store);
    await runInDurableObject(store, async (inst: RelayStore) => {
      const g = gate();
      const recorded = gate();
      const mock = inst.mockSender(() => T0 + 1_000);
      const slow: DispatchSender = {
        async send(ref) {
          const out = await mock.send(ref);
          recorded.open();
          await g.opened;
          return out;
        },
      };
      const run = inst.dispatchDue({ sender: slow, lookup: registered, now: () => T0 + 1_000 });
      await recorded.opened;
      internals(inst).inFlight.clear(); // what a restart loses
      await inst.dispatchDue({ sender: inst.mockSender(() => T0 + 2_000), lookup: registered, now: () => T0 + 2_000 });
      g.open();
      await run;
    });
    await dispatch(store, T0 + 3_000);
    const snap = await snapshot(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: "send_interrupted" });
    expect(snap.mockSends).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. R1, R1 redelivered, separate R2: 41 -> 42 -> 42 -> 42
// ---------------------------------------------------------------------------

describe("case 4: result sequence and duplicate results", () => {
  it("R1 first, R1 redelivered, separate R2: seq 41 -> 42 -> 42 -> 42, final duplicate_result_held", async () => {
    const store = freshStore("seq");
    await accept(store);
    await setSeq(store, 41);
    await dispatch(store, T0 + 1_000);
    const seqs = [await readSignal(store, T0 + 1_500)];

    expect((await deliver(resultEvent(R1, T0 + 10_000), store, { deliveryId: "dlv-r1" })).body).toEqual({
      outcome: "result_confirmed",
    });
    seqs.push(await readSignal(store, T0 + 10_500));

    // Same R1 again: once with the same delivery ID, once with a new ID and time.
    expect((await deliver(resultEvent(R1, T0 + 10_000), store, { deliveryId: "dlv-r1", now: T0 + 11_000 })).body).toEqual({
      outcome: "duplicate",
    });
    expect((await deliver(resultEvent(R1, T0 + 70_000, T0 + 10_000), store, { deliveryId: "dlv-r1-retry" })).body).toEqual({
      outcome: "duplicate",
    });
    seqs.push(await readSignal(store, T0 + 70_500));

    expect((await deliver(resultEvent(R2, T0 + 80_000), store, { deliveryId: "dlv-r2" })).body).toEqual({
      outcome: "held",
      reason: "duplicate_result",
    });
    seqs.push(await readSignal(store, T0 + 80_500));
    expect(seqs).toEqual([41, 42, 42, 42]);

    // R2 redelivered is the same comment again: a plain duplicate that
    // leaves the request held. No pass sends anything more.
    expect((await deliver(resultEvent(R2, T0 + 90_000, T0 + 80_000), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 100_000);
    const snap = await snapshot(store);
    expect(snap.seq).toBe(42);
    expect(snap.request).toMatchObject({
      status: "duplicate_result_held",
      firstResultId: R1,
      resultSeq: 42,
      conflictResultId: R2,
      checkReason: "duplicate_result",
    });
    expect(snap.request!.conflictAt).not.toBeNull();
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1, R2]);
    expect(snap.mockSends).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 5. held vs needs_check: late results, and no automatic resend
// ---------------------------------------------------------------------------

describe("case 5: a late result after held stays closed, after needs_check it is confirmed", () => {
  const muse: DispatchDeps["lookup"] = (id) => {
    const reg = registered(id);
    return reg && ({ ...reg, target: "Muse" } satisfies RegisteredRequest);
  };

  it.each([
    ["HTTP 429", { answer: answerWith(429) }, "refused:rate_limited", 1],
    ["HTTP 400", { answer: answerWith(400) }, "refused:http_400", 1],
    ["HTTP 500", { answer: answerWith(500) }, "refused:http_500", 1],
    ["HTTP 503", { answer: answerWith(503) }, "refused:http_503", 1],
    ["target without a webhook connection (Muse)", { lookup: muse }, "refused:no_connection", 0],
  ] as const)("held after %s: late R1 is result_after_close, seq stays 41, no resend", async (_label, opts, reason, sends) => {
    const store = freshStore("held");
    await accept(store);
    await setSeq(store, 41);
    await dispatch(store, T0 + 1_000, opts);
    expect((await snapshot(store)).request).toMatchObject({ status: "held", checkReason: reason });

    const late = await deliver(resultEvent(R1, T0 + 120_000), store);
    expect(late.body).toEqual({ outcome: "held", reason: "result_after_close" });
    expect(await readSignal(store, T0 + 120_500)).toBe(41);

    expect((await deliver(commentEvent(T0 + 3_600_000, {}, { writtenAt: T0 }), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 3_601_000);
    const snap = await snapshot(store);
    expect(snap.request).toMatchObject({ status: "held", checkReason: reason, firstResultId: null });
    expect(snap.mockSends).toHaveLength(sends);
    expect(snap.attempts).toHaveLength(1);
  });

  it.each([
    ["a lost answer", { answer: (): Response => { throw new Error("simulated reset"); } }, "send_failed", T0 + 1_000],
    ["an unexpected 202", { answer: answerWith(202) }, "unexpected_status_202", T0 + 1_000],
    ["no result within 10 minutes", {}, "no_result_in_window", T0 + 1_000 + OBSERVATION_WINDOW_MS],
  ] as const)("needs_check after %s: late R1 before expiry is confirmed, seq 41 -> 42, no resend", async (_label, opts, reason, checkAt) => {
    const store = freshStore("needs-check");
    await accept(store);
    await setSeq(store, 41);
    await dispatch(store, T0 + 1_000, opts);
    await dispatch(store, checkAt);
    expect((await snapshot(store)).request).toMatchObject({ status: "needs_check", checkReason: reason });

    const lateAt = checkAt + 60_000;
    expect((await deliver(resultEvent(R1, lateAt), store)).body).toEqual({ outcome: "result_confirmed" });
    expect(await readSignal(store, lateAt + 500)).toBe(42);

    expect((await deliver(commentEvent(lateAt + 60_000, {}, { writtenAt: T0 }), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, lateAt + 61_000);
    const snap = await snapshot(store);
    expect(snap.request).toMatchObject({ status: "result_confirmed", firstResultId: R1, resultSeq: 42, checkReason: reason });
    expect(snap.mockSends).toHaveLength(1);
  });

  it("needs_check, then a result after the request expired: result_after_close, seq stays 41", async () => {
    const store = freshStore("needs-check-expired");
    const shortLived: DispatchDeps["lookup"] = (id) => {
      const reg = registered(id);
      return reg && { ...reg, expiresAt: new Date(T0 + 20 * 60_000).toISOString() };
    };
    await accept(store);
    await setSeq(store, 41);
    await dispatch(store, T0 + 1_000, { lookup: shortLived, answer: () => { throw new Error("simulated reset"); } });
    expect((await snapshot(store)).request).toMatchObject({ status: "needs_check" });
    const late = await deliver(resultEvent(R1, T0 + 21 * 60_000), store);
    expect(late.body).toEqual({ outcome: "held", reason: "result_after_close" });
    await dispatch(store, T0 + 22 * 60_000, { lookup: shortLived });
    const snap = await snapshot(store);
    expect(snap.seq).toBe(41);
    expect(snap.request).toMatchObject({ status: "expired", firstResultId: null });
    expect(snap.mockSends).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 6. Through the Worker and the real adapter: wire fields and masking
// ---------------------------------------------------------------------------

describe("case 6: Worker -> store -> alarm -> Grok adapter -> result -> signal", () => {
  const ALLOWED_FIELDS = ["comment_id", "expires_at", "issue", "kind", "request_id", "thread_root_id", "v"];

  it("runs the whole mock round trip through the Worker routes and alarm(), sending 7 fields with the key masked", async () => {
    // The Worker opens its store by one fixed name; point it at this test's own.
    const namespace = env.RELAY_STORE;
    const id = namespace.idFromName(`age30-worker-${crypto.randomUUID()}`);
    const store = namespace.get(id);
    const isolated = { idFromName: () => id, get: (i: DurableObjectId) => namespace.get(i) } as unknown as Env["RELAY_STORE"];
    const workerEnv = { ...env, RELAY_STORE: isolated };
    const post = async (event: Body) => {
      const raw = JSON.stringify(event);
      const req = new Request(EVENTS_URL, {
        method: "POST",
        headers: { "linear-signature": await signLinearBody(raw, CONFIG.signingSecret), "linear-delivery": crypto.randomUUID() },
        body: raw,
      }) as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(req, workerEnv);
      const text = await res.text();
      seenResponses.push(text);
      return { status: res.status, body: JSON.parse(text) as Json };
    };

    const start = Date.now();
    expect(await post(commentEvent(start))).toEqual({ status: 200, body: { outcome: "accepted" } });
    // Sending is off in tests by default; turn it on for this one object and
    // run the real alarm handler (defaultDeps: mock sender, fixture lookup).
    await runInDurableObject(store, async (inst: RelayStore) => {
      internals(inst).env = { ...env, RELAY_DISPATCH: "mock" } as Env;
      await inst.alarm();
    });
    expect((await snapshot(store)).request).toMatchObject({ status: "acknowledged" });

    expect(await post(resultEvent(R1, Date.now(), start + 1))).toEqual({ status: 200, body: { outcome: "result_confirmed" } });
    const signal = await worker.fetch(new Request(SIGNAL_URL) as Parameters<typeof worker.fetch>[0], workerEnv);
    expect(signal.headers.get("cache-control")).toBe("no-store");
    expect(await signal.text()).toBe('{"v":1,"seq":1}');

    await runInDurableObject(store, async (inst: RelayStore, state) => {
      await inst.alarm(); // nothing is due any more: no second send
      await state.storage.deleteAlarm();
    });

    const wires = await store.mockSendRequests();
    expect(wires).toHaveLength(1);
    const wire = wires[0]!;
    expect(wire.url).toBe(MOCK_GROK_CONNECTION.url);
    expect(new URL(wire.url).hostname.endsWith(".invalid")).toBe(true);
    expect(wire.method).toBe("POST");
    expect(wire.contentType).toBe("application/json");
    expect(wire.authorization).toBe("Bearer [redacted]");
    expect(Object.keys(wire.body!).sort()).toEqual(ALLOWED_FIELDS);
    expect(wire.body).toEqual({
      v: 1,
      kind: "review_request",
      request_id: REQUEST.requestId,
      issue: MOCK_ISSUE_ID,
      comment_id: COMMENT_ID,
      thread_root_id: COMMENT_ID,
      expires_at: new Date(REQUEST.expiresAt).toISOString(),
    });

    // No secret, comment text or internal-only field is stored or answered.
    const dump = await dumpStorage(store);
    for (const leaked of [MOCK_GROK_CONNECTION.bearerKey, CONFIG.signingSecret, REQUEST.question, RESULT_TEXT]) {
      expect(dump).not.toContain(leaked);
      expect(seenResponses.join("\n")).not.toContain(leaked);
    }
    expect(JSON.stringify(wire.body)).not.toMatch(/attempt|target|Grok|question|body/i);
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it("no response body in this file contained a secret or comment text", () => {
    // Runs last in this file (vitest keeps declaration order within a file).
    expect(seenResponses.length).toBeGreaterThan(50);
    const all = seenResponses.join("\n");
    for (const leaked of [MOCK_GROK_CONNECTION.bearerKey, CONFIG.signingSecret, REQUEST.question, RESULT_TEXT]) {
      expect(all).not.toContain(leaked);
    }
  });
});
