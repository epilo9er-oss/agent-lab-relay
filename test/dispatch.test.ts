import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OBSERVATION_WINDOW_MS, type DispatchRef, type DispatchSender, type SendOutcome } from "../src/dispatch";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import type { RelayCommentEvent } from "../src/linear/event";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID, MOCK_OTHER_ALLOWED_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { RelayStore, type DispatchDeps, type DispatchReport } from "../src/relay-store";
import { takeBlockedAttempts } from "./setup";

// AGE-28: send step, failure handling, result checks and the result
// sequence. Every value is synthetic; the only sender is in-process.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const INACTIVE = CONFIG.requests[1]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const R2 = "00000000-0000-4000-8000-0000000000e2";
const R3 = "00000000-0000-4000-8000-0000000000e3";
const PATH = "http://relay.test/v1/linear/events";

type Body = Record<string, unknown>;
type Json = { outcome?: string; reason?: string; error?: string };

let counter = 0;
function freshStore(label: string) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`dispatch-${label}-${++counter}`));
}
type Stub = ReturnType<typeof freshStore>;

function commentEvent(at: number, data: Body = {}, extra: Body = {}): Body {
  return {
    action: "create",
    type: "Comment",
    createdAt: new Date(at).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: at,
    data: { id: COMMENT_ID, issueId: MOCK_ISSUE_ID, body: renderRequestComment(REQUEST), ...data },
    ...extra,
  };
}

function resultBody(opts: { requestId?: string; header?: string; root?: string; status?: string; content?: string } = {}): string {
  const requestId = opts.requestId ?? REQUEST.requestId;
  return [
    `[Synthetic Reviewer | reviewer | 검토 결과 · 요청 ${opts.header ?? requestId}]`,
    `요청 ID: ${requestId}`,
    `원댓글 ID: ${opts.root ?? COMMENT_ID}`,
    `상태: ${opts.status ?? "완료"}`,
    `검토 결과: ${opts.content ?? "Check that color and sort order stay after the price filter is cleared."}`,
  ].join("\n");
}

/** A result reply under the request comment, written at `at`. */
function resultEvent(id: string, at: number, data: Body = {}, extra: Body = {}): Body {
  return commentEvent(at, { id, parentId: COMMENT_ID, body: resultBody(), ...data }, extra);
}

async function deliver(
  event: Body,
  store: IntakeStore,
  opts: { now?: number; deliveryId?: string; storeTimeoutMs?: number; onEvent?: (e: RelayCommentEvent) => void } = {},
) {
  const raw = JSON.stringify(event);
  const headers = new Headers({
    "linear-signature": await signLinearBody(raw, CONFIG.signingSecret),
    "linear-delivery": opts.deliveryId ?? crypto.randomUUID(),
  });
  const res = await handleLinearEvent(new Request(PATH, { method: "POST", headers, body: raw }), {
    config: CONFIG,
    store,
    now: () => opts.now ?? (event.webhookTimestamp as number),
    storeTimeoutMs: opts.storeTimeoutMs,
    onEvent: opts.onEvent,
  });
  return { status: res.status, body: (await res.json()) as Json };
}

const registered = (id: string) => CONFIG.requests.find((r) => r.requestId === id);

/** Runs one pass of the send step inside the Durable Object. */
function dispatch(
  store: Stub,
  now: number,
  opts: { sender?: (inst: RelayStore) => DispatchSender; lookup?: DispatchDeps["lookup"]; sendTimeoutMs?: number } = {},
): Promise<DispatchReport> {
  return runInDurableObject(store, (inst: RelayStore) =>
    inst.dispatchDue({
      sender: opts.sender ? opts.sender(inst) : inst.mockSender(() => now),
      lookup: opts.lookup ?? registered,
      now: () => now,
      sendTimeoutMs: opts.sendTimeoutMs,
    }),
  );
}

async function setSeq(store: Stub, seq: number) {
  await runInDurableObject(store, (_i: RelayStore, state) => {
    state.storage.sql.exec(`UPDATE result_signal SET seq = ? WHERE id = 1`, seq);
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function acceptRequest(store: Stub, at = T0) {
  const res = await deliver(commentEvent(at), store, { deliveryId: "dlv-request" });
  expect(res.body).toEqual({ outcome: "accepted" });
}

async function only(store: Stub) {
  const snap = await store.dispatchSnapshot();
  expect(snap.requests).toHaveLength(1);
  return { ...snap, request: snap.requests[0]! };
}

describe("send right: one send per request", () => {
  it("normal request: creating the event sends nothing, the send step sends exactly once", async () => {
    const store = freshStore("normal");
    const events: RelayCommentEvent[] = [];
    const res = await deliver(commentEvent(T0), store, { onEvent: (e) => events.push(e) });
    expect(res.body).toEqual({ outcome: "accepted" });
    expect(events).toHaveLength(1);
    expect((await store.dispatchSnapshot()).mockSends).toEqual([]);

    const report = await dispatch(store, T0);
    expect(report.sent).toEqual([REQUEST.requestId]);
    const snap = await only(store);
    expect(snap.mockSends).toHaveLength(1);
    expect(snap.request.status).toBe("acknowledged");
    expect(snap.attempts.map((a) => [a.outcome, a.late])).toEqual([["acknowledged", false]]);
    // The reservation is used up by the claim.
    expect((await store.intakeSnapshot()).reservations).toEqual([]);

    expect((await dispatch(store, T0 + 1_000)).sent).toEqual([]);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("passes only references to the sender, no comment text", async () => {
    const store = freshStore("refs");
    await acceptRequest(store);
    const seen: DispatchRef[] = [];
    await dispatch(store, T0, { sender: () => ({ send: async (ref) => (seen.push(ref), { kind: "acknowledged" }) }) });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(
      ["attemptId", "commentId", "expiresAt", "issueId", "kind", "requestId", "target", "threadRootId", "v"].sort(),
    );
    expect(seen[0]).toMatchObject({ requestId: REQUEST.requestId, commentId: COMMENT_ID, threadRootId: COMMENT_ID });
  });

  it("duplicate events and redeliveries before and after sending still send once", async () => {
    const store = freshStore("dupes");
    await acceptRequest(store);
    expect((await deliver(commentEvent(T0), store, { deliveryId: "dlv-request" })).body.outcome).toBe("duplicate");
    expect((await deliver(commentEvent(T0 + 60_000), store)).body.outcome).toBe("duplicate");
    await dispatch(store, T0 + 60_000);
    // Redelivered after the send: not pending any more, so no reservation comes back.
    expect((await deliver(commentEvent(T0 + 3_600_000), store)).body.outcome).toBe("duplicate");
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
    await dispatch(store, T0 + 3_600_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("concurrent alarms: only the run that wins the conditional update sends", async () => {
    const store = freshStore("concurrent");
    await acceptRequest(store);
    const reports = await runInDurableObject(store, async (inst: RelayStore) => {
      let calls = 0;
      const slow: DispatchSender = {
        async send(ref) {
          calls++;
          await sleep(20);
          return inst.mockSender(() => T0).send(ref);
        },
      };
      const deps: DispatchDeps = { sender: slow, lookup: registered, now: () => T0 };
      const all = await Promise.all(Array.from({ length: 5 }, () => inst.dispatchDue(deps)));
      expect(calls).toBe(1);
      return all;
    });
    expect(reports.map((r) => r.sent.length).sort()).toEqual([0, 0, 0, 0, 1]);
    // The losers saw a live send and did not mark it needs_check.
    expect(reports.flatMap((r) => r.changed)).toEqual([]);
    const snap = await only(store);
    expect(snap.mockSends).toHaveLength(1);
    expect(snap.request.status).toBe("acknowledged");
  });

  it("recovers a missing reservation while pending, then sends once", async () => {
    // Since fix 3 the send step restores it on its own; the redelivery that
    // follows is then a plain duplicate.
    const store = freshStore("recover");
    await acceptRequest(store);
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    expect((await dispatch(store, T0)).sent).toEqual([REQUEST.requestId]);
    const again = await deliver(commentEvent(T0 + 1_000), store);
    expect(again.body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 1_000);
    await dispatch(store, T0 + 2_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("does not send before the reservation is due, and keeps that reservation as it is", async () => {
    const store = freshStore("not-due");
    await acceptRequest(store);
    const before = (await store.intakeSnapshot()).reservations;
    expect((await dispatch(store, T0 - 1)).sent).toEqual([]);
    expect((await only(store)).request.status).toBe("pending");
    expect((await store.intakeSnapshot()).reservations).toEqual(before);
  });
});

describe("re-check right before sending", () => {
  it("an inactive request is cancelled and not sent", async () => {
    const store = freshStore("inactive");
    await acceptRequest(store);
    const off = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, active: false };
    };
    const report = await dispatch(store, T0, { lookup: off });
    expect(report.changed).toEqual([{ requestId: REQUEST.requestId, status: "cancelled", reason: "request_inactive" }]);
    const snap = await only(store);
    expect(snap.mockSends).toEqual([]);
    expect(snap.request.status).toBe("cancelled");
  });

  it("an unregistered request is cancelled and not sent", async () => {
    const store = freshStore("unregistered");
    await acceptRequest(store);
    await dispatch(store, T0, { lookup: () => undefined });
    const snap = await only(store);
    expect(snap.mockSends).toEqual([]);
    expect(snap.request.status).toBe("cancelled");
  });

  it("a request that expired before its alarm ran is expired and not sent", async () => {
    const store = freshStore("expired");
    await acceptRequest(store);
    const soon = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, expiresAt: new Date(T0 + 5_000).toISOString() };
    };
    await dispatch(store, T0 + 5_000, { lookup: soon });
    const snap = await only(store);
    expect(snap.mockSends).toEqual([]);
    expect(snap.request).toMatchObject({ status: "expired", checkReason: "request_expired" });
  });
});

describe("failures while sending: needs_check, never an automatic resend", () => {
  const cases: { label: string; sender: () => DispatchSender; status: string; reason: string }[] = [
    {
      label: "the send fails",
      sender: () => ({ send: () => Promise.reject(new Error("simulated connection reset")) }),
      status: "needs_check",
      reason: "send_failed",
    },
    {
      label: "the response is lost (no answer before the timeout)",
      sender: () => ({ send: () => new Promise<SendOutcome>(() => {}) }),
      status: "needs_check",
      reason: "send_timeout",
    },
    {
      label: "the target refuses",
      sender: () => ({ send: async () => ({ kind: "refused", reason: "rate_limited" }) }),
      status: "held",
      reason: "refused:rate_limited",
    },
  ];

  it.each(cases)("$label -> $status ($reason), sent once", async ({ sender, status, reason }) => {
    const store = freshStore("fail");
    await acceptRequest(store);
    let calls = 0;
    const counted = () => {
      const inner = sender();
      return { send: (ref: DispatchRef) => (calls++, inner.send(ref)) };
    };
    await dispatch(store, T0, { sender: counted, sendTimeoutMs: 20 });
    expect((await only(store)).request).toMatchObject({ status, checkReason: reason });
    // Later alarms, redeliveries and the end of the window do not resend.
    await deliver(commentEvent(T0 + 60_000), store);
    await dispatch(store, T0 + 60_000, { sender: counted });
    await dispatch(store, T0 + OBSERVATION_WINDOW_MS + 1, { sender: counted });
    expect(calls).toBe(1);
    expect((await only(store)).request.status).toBe(status);
  });

  it("a send cut off by a restart is found by the next alarm and marked needs_check", async () => {
    const store = freshStore("restart");
    await acceptRequest(store);
    // As if the instance died after claiming the send right and before
    // recording the answer: the row says `sending`, nothing is in flight.
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(
        `UPDATE intake_requests SET status = 'sending', send_attempt_id = 'attempt-lost', send_started_at = ?`,
        new Date(T0).toISOString(),
      );
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    const report = await dispatch(store, T0 + 1_000);
    expect(report).toEqual({
      sent: [],
      changed: [{ requestId: REQUEST.requestId, status: "needs_check", reason: "send_interrupted" }],
    });
    expect((await store.dispatchSnapshot()).mockSends).toEqual([]);
  });

  it("no result within 10 minutes of sending -> needs_check; the request is not sent again", async () => {
    const store = freshStore("window");
    await acceptRequest(store);
    await dispatch(store, T0);
    expect((await dispatch(store, T0 + OBSERVATION_WINDOW_MS - 1)).changed).toEqual([]);
    expect((await dispatch(store, T0 + OBSERVATION_WINDOW_MS)).changed).toEqual([
      { requestId: REQUEST.requestId, status: "needs_check", reason: "no_result_in_window" },
    ]);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
    // A late but valid result before expiry is still matched.
    const late = await deliver(resultEvent(R1, T0 + OBSERVATION_WINDOW_MS + 60_000), store);
    expect(late.body).toEqual({ outcome: "result_confirmed" });
  });
});

describe("result before the HTTP response, and late responses", () => {
  it("a result that arrives while the send is still open wins; the late 200 does not overwrite it", async () => {
    const store = freshStore("result-first");
    await acceptRequest(store);
    await setSeq(store, 41);
    const outcome = await runInDurableObject(store, async (inst: RelayStore) => {
      const direct: IntakeStore = {
        claim: (c) => inst.claim(c),
        recordReceipt: (r) => inst.recordReceipt(r),
        submitResult: (r) => inst.submitResult(r),
      };
      let resultReply: Json | undefined;
      await inst.dispatchDue({
        sender: {
          async send() {
            resultReply = (await deliver(resultEvent(R1, T0 + 30_000), direct)).body;
            return { kind: "acknowledged" };
          },
        },
        lookup: registered,
        now: () => T0 + 31_000,
      });
      return resultReply;
    });
    expect(outcome).toEqual({ outcome: "result_confirmed" });
    const snap = await only(store);
    expect(snap.request).toMatchObject({ status: "result_confirmed", firstResultId: R1, resultSeq: 42 });
    expect(snap.seq).toBe(42);
    expect(snap.attempts.map((a) => [a.outcome, a.late])).toEqual([["acknowledged", true]]);
  });

  it("a late failure answer does not overwrite a confirmed result either", async () => {
    const store = freshStore("late-fail");
    await acceptRequest(store);
    await runInDurableObject(store, async (inst: RelayStore) => {
      const direct: IntakeStore = {
        claim: (c) => inst.claim(c),
        recordReceipt: (r) => inst.recordReceipt(r),
        submitResult: (r) => inst.submitResult(r),
      };
      await inst.dispatchDue({
        sender: {
          async send() {
            await deliver(resultEvent(R1, T0 + 30_000), direct);
            throw new Error("connection dropped after the result was written");
          },
        },
        lookup: registered,
        now: () => T0 + 31_000,
      });
    });
    const snap = await only(store);
    expect(snap.request.status).toBe("result_confirmed");
    expect(snap.attempts.map((a) => [a.outcome, a.late])).toEqual([["send_failed", true]]);
  });
});

describe("save failure and late completion (AGE-27 follow-up)", () => {
  it("a claim that throws saves nothing and sends nothing; the accepted retry sends once", async () => {
    const store = freshStore("save-fail");
    let fail = true;
    const flaky: IntakeStore = {
      claim: (c) => (fail ? ((fail = false), Promise.reject(new Error("simulated storage failure"))) : store.claim(c)),
      recordReceipt: (r) => store.recordReceipt(r),
      submitResult: (r) => store.submitResult(r),
    };
    expect((await deliver(commentEvent(T0), flaky)).status).toBe(503);
    expect((await dispatch(store, T0)).sent).toEqual([]);
    expect((await deliver(commentEvent(T0 + 61_000), flaky)).body).toEqual({ outcome: "accepted" });
    await dispatch(store, T0 + 61_000);
    await dispatch(store, T0 + 62_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  const orders = [
    { label: "retry arrives before the alarm", retryFirst: true },
    { label: "alarm runs before the retry", retryFirst: false },
  ];
  it.each(orders)("save commits after the 503 deadline, $label -> one send", async ({ retryFirst }) => {
    const store = freshStore("late-commit");
    let committed: Promise<unknown> = Promise.resolve();
    const slow: IntakeStore = {
      claim: (c) => {
        const p = store.claim(c);
        committed = p;
        return p.then(async (r) => (await sleep(30), r));
      },
      recordReceipt: (r) => store.recordReceipt(r),
    };
    const first = await deliver(commentEvent(T0), slow, { storeTimeoutMs: 5 });
    expect(first).toEqual({ status: 503, body: { error: "store_unavailable" } });
    await committed;
    // Linear sees a failure, but the pending request and its reservation are saved.
    expect((await store.intakeSnapshot()).reservations).toHaveLength(1);

    const retry = () => deliver(commentEvent(T0 + 61_000), store);
    if (retryFirst) expect((await retry()).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 61_000);
    if (!retryFirst) expect((await retry()).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 62_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
    await sleep(40);
  });

  it("an outcome that cannot be saved leaves the request for the next sweep, not a resend", async () => {
    const store = freshStore("finish-fail");
    await acceptRequest(store);
    await runInDurableObject(store, async (inst: RelayStore, state) => {
      let calls = 0;
      const sender: DispatchSender = {
        async send(ref) {
          calls++;
          await inst.mockSender(() => T0).send(ref);
          // Drop the attempt row's table so recording the answer fails.
          state.storage.sql.exec(`ALTER TABLE dispatch_attempts RENAME TO dispatch_attempts_off`);
          return { kind: "acknowledged" };
        },
      };
      await expect(inst.dispatchDue({ sender, lookup: registered, now: () => T0 })).rejects.toThrow();
      state.storage.sql.exec(`ALTER TABLE dispatch_attempts_off RENAME TO dispatch_attempts`);
      const next = await inst.dispatchDue({ sender, lookup: registered, now: () => T0 + 1_000 });
      expect(next.changed).toEqual([{ requestId: REQUEST.requestId, status: "needs_check", reason: "send_interrupted" }]);
      expect(calls).toBe(1);
    });
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });
});

describe("result checks", () => {
  async function sentStore(label: string) {
    const store = freshStore(label);
    await acceptRequest(store);
    await dispatch(store, T0);
    await setSeq(store, 41);
    return store;
  }
  const AT = T0 + 120_000;
  const cases: { label: string; event: Body; outcome: string; reason?: string }[] = [
    { label: "other allowed issue", event: resultEvent(R1, AT, { issueId: MOCK_OTHER_ALLOWED_ISSUE_ID }), outcome: "held", reason: "result_mismatch" },
    { label: "other parent comment", event: resultEvent(R1, AT, { parentId: R3 }), outcome: "held", reason: "result_mismatch" },
    { label: "request ID line differs", event: resultEvent(R1, AT, { body: resultBody({ requestId: "R-0000-0009", header: REQUEST.requestId }) }), outcome: "held", reason: "result_mismatch" },
    { label: "original comment ID differs", event: resultEvent(R1, AT, { body: resultBody({ root: R3 }) }), outcome: "held", reason: "result_mismatch" },
    { label: "status is not complete", event: resultEvent(R1, AT, { body: resultBody({ status: "진행 중" }) }), outcome: "held", reason: "result_incomplete" },
    { label: "empty result text", event: resultEvent(R1, AT, { body: resultBody({ content: "  " }) }), outcome: "held", reason: "result_incomplete" },
    { label: "layout broken after the header", event: resultEvent(R1, AT, { body: `${resultBody().split("\n")[0]}\nfree text` }), outcome: "held", reason: "result_malformed" },
    { label: "written before the request comment", event: resultEvent(R1, AT, {}, { createdAt: new Date(T0 - 1).toISOString() }), outcome: "held", reason: "result_order_invalid" },
    { label: "same timestamp as the request comment", event: resultEvent(R1, AT, {}, { createdAt: new Date(T0).toISOString() }), outcome: "held", reason: "result_order_unknown" },
    { label: "no creation time", event: resultEvent(R1, AT, {}, { createdAt: undefined }), outcome: "held", reason: "result_order_unknown" },
    { label: "inactive request ID", event: resultEvent(R1, AT, { body: resultBody({ requestId: INACTIVE.requestId }) }), outcome: "ignored", reason: "request_inactive" },
    { label: "ordinary reply", event: resultEvent(R1, AT, { body: "Thanks, looks good." }), outcome: "ignored", reason: "not_top_level" },
  ];

  it.each(cases)("$label -> $outcome $reason, sequence unchanged", async ({ event, outcome, reason }) => {
    const store = await sentStore("check");
    const res = await deliver(event, store);
    expect(res).toEqual({ status: 200, body: reason ? { outcome, reason } : { outcome } });
    const snap = await only(store);
    expect(snap.seq).toBe(41);
    expect(snap.request).toMatchObject({ status: "acknowledged", firstResultId: null });
    expect(snap.results).toEqual([]);
  });

  it("a result for a registered request that was never saved is ignored", async () => {
    const store = freshStore("no-request");
    const res = await deliver(resultEvent(R1, AT), store);
    expect(res.body).toEqual({ outcome: "ignored", reason: "unknown_request" });
    expect((await store.dispatchSnapshot()).seq).toBe(0);
  });

  it("a result after the request expired does not raise the sequence", async () => {
    const store = await sentStore("closed");
    const soon = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, expiresAt: new Date(T0 + 60_000).toISOString() };
    };
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`UPDATE intake_requests SET expires_at = ?`, new Date(T0 + 60_000).toISOString());
    });
    await dispatch(store, T0 + 60_000, { lookup: soon });
    expect((await only(store)).request.status).toBe("expired");
    expect((await deliver(resultEvent(R1, AT), store)).body).toEqual({ outcome: "held", reason: "result_after_close" });
    expect((await store.dispatchSnapshot()).seq).toBe(41);
  });
});

describe("result sequence (AGE-30 scenario)", () => {
  it("41 -> R1 42 -> R1 again 42 -> different R2 42, held as duplicate result", async () => {
    const store = freshStore("age30");
    await acceptRequest(store);
    await dispatch(store, T0);
    await setSeq(store, 41);
    expect((await store.dispatchSnapshot()).seq).toBe(41);

    const r1 = await deliver(resultEvent(R1, T0 + 120_000), store, { deliveryId: "dlv-r1" });
    expect(r1.body).toEqual({ outcome: "result_confirmed" });
    expect((await store.dispatchSnapshot()).seq).toBe(42);

    const r1again = await deliver(resultEvent(R1, T0 + 120_000), store, { deliveryId: "dlv-r1-retry" });
    expect(r1again.body).toEqual({ outcome: "duplicate" });
    expect((await store.dispatchSnapshot()).seq).toBe(42);

    const r2 = await deliver(resultEvent(R2, T0 + 180_000), store, { deliveryId: "dlv-r2" });
    expect(r2.body).toEqual({ outcome: "held", reason: "duplicate_result" });
    const snap = await only(store);
    expect(snap.seq).toBe(42);
    expect(snap.request).toMatchObject({
      status: "duplicate_result_held",
      firstResultId: R1,
      resultSeq: 42,
      conflictResultId: R2,
      checkReason: "duplicate_result",
    });
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1, R2]);

    // Further copies change nothing; the sequence never goes back.
    expect((await deliver(resultEvent(R2, T0 + 180_000), store)).body).toEqual({ outcome: "duplicate" });
    expect((await deliver(resultEvent(R3, T0 + 240_000), store)).body).toEqual({ outcome: "held", reason: "duplicate_result" });
    const end = await only(store);
    expect(end.seq).toBe(42);
    expect(end.request).toMatchObject({ firstResultId: R1, conflictResultId: R2, status: "duplicate_result_held" });
    expect(end.mockSends).toHaveLength(1);
    expect((await store.intakeSnapshot()).receipts.map((r) => [r.deliveryId, r.outcome, r.reason])).toEqual([
      ["dlv-request", "accepted", null],
      ["dlv-r1", "result_confirmed", null],
      ["dlv-r1-retry", "duplicate", null],
      ["dlv-r2", "held", "duplicate_result"],
      [expect.any(String), "duplicate", null],
      [expect.any(String), "held", "duplicate_result"],
    ]);
  });

  it("two different results arriving at once: one confirms, the other is held, sequence +1 only", async () => {
    const store = freshStore("race");
    await acceptRequest(store);
    await dispatch(store, T0);
    await setSeq(store, 41);
    const replies = await Promise.all([
      deliver(resultEvent(R1, T0 + 120_000), store),
      deliver(resultEvent(R2, T0 + 120_500), store),
    ]);
    expect(replies.map((r) => r.body.outcome).sort()).toEqual(["held", "result_confirmed"]);
    const snap = await only(store);
    expect(snap.seq).toBe(42);
    expect(snap.request.status).toBe("duplicate_result_held");
    expect([snap.request.firstResultId, snap.request.conflictResultId].sort()).toEqual([R1, R2].sort());
  });

  it("two results found before any was confirmed: neither is chosen, sequence stays 41, nothing is sent", async () => {
    const store = freshStore("before-confirm");
    await acceptRequest(store);
    await setSeq(store, 41);
    // R1 arrives while the request is still pending (never sent).
    expect((await deliver(resultEvent(R1, T0 + 60_000), store)).body).toEqual({
      outcome: "held",
      reason: "result_before_send",
    });
    expect((await deliver(resultEvent(R2, T0 + 70_000), store)).body).toEqual({
      outcome: "held",
      reason: "duplicate_result",
    });
    expect((await dispatch(store, T0 + 80_000)).sent).toEqual([]);
    const snap = await only(store);
    expect(snap.seq).toBe(41);
    // Since fix 4 the request keeps its own hold reason; the conflict is
    // recorded next to it.
    expect(snap.request).toMatchObject({
      status: "held",
      checkReason: "result_before_send",
      firstResultId: null,
      conflictResultId: R2,
    });
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1, R2]);
    expect(snap.mockSends).toEqual([]);
  });
});

describe("alarm path and network", () => {
  it("with RELAY_DISPATCH=mock the alarm sends once through the mock sender; no real network", async () => {
    const store = freshStore("alarm");
    await runInDurableObject(store, (inst: RelayStore) => {
      // Tests run with sending off (vitest.config.ts); turn it on for this instance only.
      (inst as unknown as { env: Env }).env = { ...env, RELAY_DISPATCH: "mock" } as Env;
    });
    const now = Date.now();
    expect((await deliver(commentEvent(now), store, { now })).body).toEqual({ outcome: "accepted" });
    const alarmAt = await runInDurableObject(store, (_i: RelayStore, state) => state.storage.getAlarm());
    expect(alarmAt).not.toBeNull();
    await runDurableObjectAlarm(store);
    const snap = await only(store);
    expect(snap.mockSends).toHaveLength(1);
    expect(snap.request.status).toBe("acknowledged");
    // Next alarm: the end of the 10-minute window (expiry of the fixture is later).
    const next = await runInDurableObject(store, (_i: RelayStore, state) => state.storage.getAlarm());
    expect(next).toBe(Date.parse(snap.request.sendStartedAt!) + OBSERVATION_WINDOW_MS);
    await runDurableObjectAlarm(store);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it("with sending off (the test default) the alarm does nothing", async () => {
    const store = freshStore("alarm-off");
    await acceptRequest(store, Date.now());
    expect(await runInDurableObject(store, (_i: RelayStore, state) => state.storage.getAlarm())).toBeNull();
    await runInDurableObject(store, (inst: RelayStore) => inst.alarm());
    expect((await store.dispatchSnapshot()).mockSends).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Review fixes (v2)
// ---------------------------------------------------------------------------

type Internals = { env: Env; inFlight: Set<string> };
const internals = (inst: RelayStore) => inst as unknown as Internals;

/** Turns sending on for one Durable Object instance (tests default to off). */
async function enableSending(store: Stub) {
  await runInDurableObject(store, (inst: RelayStore) => {
    internals(inst).env = { ...env, RELAY_DISPATCH: "mock" } as Env;
  });
}

const getAlarm = (store: Stub) =>
  runInDurableObject(store, (_i: RelayStore, state) => state.storage.getAlarm());

/** A sender whose single call waits until `release` is called. */
function blockingSender() {
  let release!: (o: SendOutcome) => void;
  let started!: () => void;
  const startedP = new Promise<void>((r) => (started = r));
  let calls = 0;
  const sender: DispatchSender = {
    send: () => {
      calls++;
      started();
      return new Promise<SendOutcome>((r) => (release = r));
    },
  };
  return { sender, started: startedP, release: (o: SendOutcome) => release(o), calls: () => calls };
}

describe("fix 1: recovery alarm while sending (alarm scheduling)", () => {
  // Real-clock times one hour ahead, so no alarm comes due on its own while
  // a test runs. Senders are created inside the Durable Object, since a
  // promise from the test context cannot be awaited there.
  it("arms an alarm at send start + 10 min before the send runs; other events do not drop or postpone it", async () => {
    const store = freshStore("arm");
    await enableSending(store);
    const at = Date.now() + 3_600_000;
    await acceptRequest(store, at);
    expect(await getAlarm(store)).toBe(at); // the reservation's due time

    const calls = await runInDurableObject(store, async (inst: RelayStore, state) => {
      const direct: IntakeStore = {
        claim: (c) => inst.claim(c),
        recordReceipt: (r) => inst.recordReceipt(r),
        submitResult: (r) => inst.submitResult(r),
      };
      const block = blockingSender();
      const done = inst.dispatchDue({ sender: block.sender, lookup: registered, now: () => at });
      await block.started;
      const deadline = at + OBSERVATION_WINDOW_MS;
      expect(await state.storage.getAlarm()).toBe(deadline);

      // A redelivered request comment and an unrelated result both re-arm
      // the alarm while the send is open; the recovery time must survive.
      expect((await deliver(commentEvent(at + 1_000), direct)).body).toEqual({ outcome: "duplicate" });
      expect(await state.storage.getAlarm()).toBe(deadline);
      const partial = resultEvent(R1, at + 2_000, { body: resultBody({ status: "진행 중" }) });
      expect((await deliver(partial, direct)).body).toEqual({ outcome: "held", reason: "result_incomplete" });
      expect(await state.storage.getAlarm()).toBe(deadline);

      block.release({ kind: "acknowledged" });
      await done;
      expect(await state.storage.getAlarm()).toBe(deadline);
      return block.calls();
    });
    expect(calls).toBe(1);
    expect((await only(store)).request.status).toBe("acknowledged");
  });

  it("arms the alarm at expiry when that comes before the end of the window", async () => {
    const store = freshStore("arm-expiry");
    await acceptRequest(store);
    const expiry = T0 + 60_000;
    const soon = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, expiresAt: new Date(expiry).toISOString() };
    };
    const armed = await runInDurableObject(store, async (inst: RelayStore, state) => {
      const block = blockingSender();
      const done = inst.dispatchDue({ sender: block.sender, lookup: soon, now: () => T0 });
      await block.started;
      const alarm = await state.storage.getAlarm();
      block.release({ kind: "acknowledged" });
      await done;
      return alarm;
    });
    expect(armed).toBe(expiry);
  });

  it("a send cut off mid-call is recovered by the scheduled alarm alone: needs_check, 0 extra sends", async () => {
    const store = freshStore("cutoff");
    await enableSending(store);
    const at = Date.now() + 3_600_000;
    await acceptRequest(store, at);
    let block!: ReturnType<typeof blockingSender>;
    const armed = await runInDurableObject(store, async (inst: RelayStore, state) => {
      block = blockingSender();
      void inst.dispatchDue({ sender: block.sender, lookup: registered, now: () => at }).catch(() => {});
      await block.started;
      const alarm = await state.storage.getAlarm();
      // The instance "dies": its memory of the live send is gone.
      internals(inst).inFlight.clear();
      return alarm;
    });
    expect(armed).toBe(at + OBSERVATION_WINDOW_MS);

    // No comment, redelivery or result arrives; only the armed alarm runs.
    expect(await runDurableObjectAlarm(store)).toBe(true);
    const snap = await only(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: "send_interrupted" });
    expect(block.calls()).toBe(1);
    expect(snap.mockSends).toEqual([]);
    // What is left to wait for is the expiry, not an immediate re-run.
    expect(await getAlarm(store)).toBe(Date.parse(REQUEST.expiresAt));

    // The old call answering now changes nothing.
    await runInDurableObject(store, async () => {
      block.release({ kind: "acknowledged" });
      await sleep(5);
    });
    expect((await only(store)).request.status).toBe("needs_check");
  });

  it("an alarm run that throws re-arms itself later, gives up after a few tries, and never resends", async () => {
    const store = freshStore("alarm-throws");
    await enableSending(store);
    // Make every send-step run fail inside transaction A.
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`ALTER TABLE dispatch_attempts RENAME TO dispatch_attempts_off`);
    });
    const now = Date.now();
    expect((await deliver(commentEvent(now), store, { now })).body).toEqual({ outcome: "accepted" });

    await runDurableObjectAlarm(store);
    const retryAt = await getAlarm(store);
    expect(retryAt).not.toBeNull();
    expect(retryAt!).toBeGreaterThan(Date.now() + 50_000);
    expect((await store.intakeSnapshot()).requests[0]!.status).toBe("pending");

    // Keep failing: the retries stop on their own.
    let runs = 0;
    while ((await runDurableObjectAlarm(store)) && runs < 20) runs++;
    expect(runs).toBeLessThanOrEqual(5);
    expect(await getAlarm(store)).toBeNull();

    // Storage works again; the next event re-arms and the request is sent once.
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`ALTER TABLE dispatch_attempts_off RENAME TO dispatch_attempts`);
    });
    expect((await store.dispatchSnapshot()).mockSends).toEqual([]);
    const later = Date.now();
    expect((await deliver(commentEvent(later), store, { now: later })).body).toEqual({ outcome: "duplicate" });
    expect(await runDurableObjectAlarm(store)).toBe(true);
    await runDurableObjectAlarm(store);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });
});

describe("fix 3: missing reservation restored by the send step (direct calls)", () => {
  async function orphan(label: string) {
    const store = freshStore(label);
    await acceptRequest(store);
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
    });
    return store;
  }

  it("valid pending request: restored without a redelivery, sent exactly once", async () => {
    const store = await orphan("orphan-ok");
    const report = await dispatch(store, T0);
    expect(report.changed).toEqual([
      { requestId: REQUEST.requestId, status: "pending", reason: "reservation_restored" },
    ]);
    expect(report.sent).toEqual([REQUEST.requestId]);
    await dispatch(store, T0 + 1_000);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });

  it("expired request: not restored, 0 sends", async () => {
    const store = await orphan("orphan-expired");
    const soon = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, expiresAt: new Date(T0).toISOString() };
    };
    await dispatch(store, T0, { lookup: soon });
    const snap = await only(store);
    expect(snap.request).toMatchObject({ status: "expired", checkReason: "request_expired" });
    expect(snap.mockSends).toEqual([]);
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
  });

  it("inactive request: not restored, 0 sends", async () => {
    const store = await orphan("orphan-inactive");
    const off = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, active: false };
    };
    await dispatch(store, T0, { lookup: off });
    const snap = await only(store);
    expect(snap.request).toMatchObject({ status: "cancelled", checkReason: "request_inactive" });
    expect(snap.mockSends).toEqual([]);
  });

  it("request with a recorded send attempt: not restored, needs_check, 0 more sends", async () => {
    const store = await orphan("orphan-attempted");
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(
        `INSERT INTO dispatch_attempts (attempt_id, request_id, started_at) VALUES ('attempt-old', ?, ?)`,
        REQUEST.requestId,
        new Date(T0 - 1_000).toISOString(),
      );
    });
    let calls = 0;
    await dispatch(store, T0, { sender: () => ({ send: async () => (calls++, { kind: "acknowledged" }) }) });
    expect(calls).toBe(0);
    expect((await only(store)).request).toMatchObject({
      status: "needs_check",
      checkReason: "reservation_missing_after_attempt",
    });
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
  });

  it("a request already sent never gets a reservation back", async () => {
    const store = freshStore("orphan-sent");
    await acceptRequest(store);
    await dispatch(store, T0);
    for (const t of [T0 + 1_000, T0 + OBSERVATION_WINDOW_MS, T0 + OBSERVATION_WINDOW_MS + 1]) await dispatch(store, t);
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
    expect((await store.dispatchSnapshot()).mockSends).toHaveLength(1);
  });
});

describe("fix 4: a late different result keeps the earlier end reason", () => {
  const off = (id: string): RegisteredRequest | undefined => {
    const r = registered(id);
    return r && { ...r, active: false };
  };
  const soon = (id: string): RegisteredRequest | undefined => {
    const r = registered(id);
    return r && { ...r, expiresAt: new Date(T0 + 1_000).toISOString() };
  };
  const cases: { label: string; close: (store: Stub) => Promise<unknown>; status: string; reason: string }[] = [
    { label: "expired", close: (s) => dispatch(s, T0 + 1_000, { lookup: soon }), status: "expired", reason: "request_expired" },
    { label: "cancelled", close: (s) => dispatch(s, T0, { lookup: off }), status: "cancelled", reason: "request_inactive" },
    {
      label: "held (refused)",
      close: (s) => dispatch(s, T0, { sender: () => ({ send: async () => ({ kind: "refused", reason: "rate_limited" }) }) }),
      status: "held",
      reason: "refused:rate_limited",
    },
  ];

  it.each(cases)("$label: R1 then a different R2 -> state and reason kept, both IDs recorded, seq 41", async ({ close, status, reason }) => {
    const store = freshStore("keep-reason");
    await acceptRequest(store);
    await setSeq(store, 41);
    await close(store);
    expect((await only(store)).request).toMatchObject({ status, checkReason: reason });

    expect((await deliver(resultEvent(R1, T0 + 120_000), store)).body).toEqual({ outcome: "held", reason: "result_after_close" });
    expect((await deliver(resultEvent(R1, T0 + 120_000), store)).body).toEqual({ outcome: "duplicate" });
    expect((await deliver(resultEvent(R2, T0 + 180_000), store)).body).toEqual({ outcome: "held", reason: "duplicate_result" });

    const snap = await only(store);
    expect(snap.request).toMatchObject({ status, checkReason: reason, firstResultId: null, conflictResultId: R2 });
    expect(snap.request.conflictAt).not.toBeNull();
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1, R2]);
    expect(snap.seq).toBe(41);
  });
});

// ---------------------------------------------------------------------------
// AGE-44: alarm failures must not strand a request in `sending` or stop
// recovery, and the two alarm-time guards are checked by the time armed.

type AlarmInternals = { ctx: DurableObjectState; scheduleNext(now: number): Promise<void> };
const alarmInternals = (inst: RelayStore) => inst as unknown as AlarmInternals;

/** Makes the next `times` setAlarm calls of this instance throw. */
function failSetAlarm(inst: RelayStore, times: number) {
  const storage = alarmInternals(inst).ctx.storage;
  const real = storage.setAlarm.bind(storage);
  let left = times;
  storage.setAlarm = (...args: Parameters<typeof real>) => {
    if (left > 0) {
      left--;
      return Promise.reject(new Error("injected setAlarm failure"));
    }
    return real(...args);
  };
}

describe("AGE-44 N2: the recovery alarm cannot be set before a send", () => {
  it("drops only this run's live-send marks and throws; 0 sends; the next run marks needs_check with 0 more sends and no 10 s loop", async () => {
    const store = freshStore("n2");
    await acceptRequest(store);
    const earlier = "00000000-0000-4000-8000-0000000000a1";

    const first = await runInDurableObject(store, async (inst: RelayStore) => {
      // A mark from some other run must survive this run's cleanup.
      internals(inst).inFlight.add(earlier);
      let calls = 0;
      failSetAlarm(inst, 1);
      const err = await inst
        .dispatchDue({ sender: { send: async () => (calls++, { kind: "acknowledged" }) }, lookup: registered, now: () => T0 })
        .then(() => null, (e: unknown) => e);
      const marks = [...internals(inst).inFlight];
      internals(inst).inFlight.delete(earlier);
      return { message: err instanceof Error ? err.message : String(err), calls, marks };
    });
    expect(first.message).toBe("injected setAlarm failure");
    expect(first.calls).toBe(0);
    expect(first.marks).toEqual([earlier]);
    let snap = await only(store);
    expect(snap.request.status).toBe("sending");
    expect(snap.mockSends).toEqual([]);

    // The next recovery run, 11 minutes later: needs_check, nothing sent.
    const later = T0 + 11 * 60_000;
    const second = await runInDurableObject(store, async (inst: RelayStore, state) => {
      let calls = 0;
      const report = await inst.dispatchDue({
        sender: { send: async () => (calls++, { kind: "acknowledged" }) },
        lookup: registered,
        now: () => later,
        scheduleAlarm: true,
      });
      return { report, calls, alarm: await state.storage.getAlarm() };
    });
    expect(second.calls).toBe(0);
    expect(second.report.sent).toEqual([]);
    snap = await only(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: "send_interrupted" });
    expect(snap.mockSends).toEqual([]);
    // Not re-armed 10 s ahead for this request: what is left is its expiry.
    expect(second.alarm).toBe(Date.parse(REQUEST.expiresAt));
    expect(second.alarm).not.toBe(later + 10_000);

    // Further runs send nothing either.
    expect((await dispatch(store, later + 60_000)).sent).toEqual([]);
    expect((await only(store)).mockSends).toEqual([]);
  });

  it("through the alarm path: the failing run re-arms, the next alarm alone marks needs_check, 0 sends", async () => {
    const store = freshStore("n2-alarm");
    await enableSending(store);
    const now = Date.now();
    expect((await deliver(commentEvent(now), store, { now })).body).toEqual({ outcome: "accepted" });

    await runInDurableObject(store, (inst: RelayStore) => failSetAlarm(inst, 1));
    expect(await runDurableObjectAlarm(store)).toBe(true);
    let snap = await only(store);
    expect(snap.request.status).toBe("sending");
    expect(snap.mockSends).toEqual([]);
    expect(await runInDurableObject(store, (inst: RelayStore) => internals(inst).inFlight.size)).toBe(0);

    expect(await runDurableObjectAlarm(store)).toBe(true);
    snap = await only(store);
    expect(snap.request).toMatchObject({ status: "needs_check", checkReason: "send_interrupted" });
    expect(snap.mockSends).toEqual([]);
    expect(await getAlarm(store)).toBe(Date.parse(REQUEST.expiresAt));
  });
});

describe("AGE-44 N1: alarm() and its own re-arm both fail", () => {
  it("the error reaches the caller of alarm(), so the platform retry can apply; nothing is sent", async () => {
    const store = freshStore("n1");
    await enableSending(store);
    // Every send-step run fails inside transaction A.
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`ALTER TABLE dispatch_attempts RENAME TO dispatch_attempts_off`);
    });
    const now = Date.now();
    expect((await deliver(commentEvent(now), store, { now })).body).toEqual({ outcome: "accepted" });

    const message = await runInDurableObject(store, async (inst: RelayStore) => {
      failSetAlarm(inst, 1);
      return inst.alarm().then(
        () => "resolved",
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
    });
    expect(message).toBe("injected setAlarm failure");

    // When the re-arm works again, the usual growing delay is used.
    const before = Date.now();
    await runInDurableObject(store, (inst: RelayStore) => inst.alarm());
    const retryAt = await getAlarm(store);
    expect(retryAt).not.toBeNull();
    expect(retryAt!).toBeGreaterThanOrEqual(before + 2 * 60_000);
    expect(retryAt!).toBeLessThan(Date.now() + 2 * 60_000 + 5_000);
    await runInDurableObject(store, (_i: RelayStore, state) => {
      state.storage.sql.exec(`ALTER TABLE dispatch_attempts_off RENAME TO dispatch_attempts`);
    });
    const snap = await only(store);
    expect(snap.request.status).toBe("pending");
    expect(snap.mockSends).toEqual([]);
  });
});

describe("AGE-44: alarm time guards, checked by the time armed", () => {
  it("a live send whose deadline is imminent is armed no earlier than 10 s from now", async () => {
    const store = freshStore("min-gap");
    await acceptRequest(store);
    const nearly = (id: string): RegisteredRequest | undefined => {
      const r = registered(id);
      return r && { ...r, expiresAt: new Date(T0 + 1_000).toISOString() };
    };
    const armed = await runInDurableObject(store, async (inst: RelayStore, state) => {
      const block = blockingSender();
      const done = inst.dispatchDue({ sender: block.sender, lookup: nearly, now: () => T0 });
      await block.started;
      const alarm = await state.storage.getAlarm();
      block.release({ kind: "acknowledged" });
      await done;
      return alarm;
    });
    // The expiry (T0 + 1 s) is earlier, but a running send never makes the
    // alarm fire sooner than one send timeout from now.
    expect(armed).toBe(T0 + 10_000);
  });

  it("a pending request with no reservation is armed for now", async () => {
    const store = freshStore("no-reservation-alarm");
    await acceptRequest(store);
    const at = T0 + 5_000;
    const armed = await runInDurableObject(store, async (inst: RelayStore, state) => {
      state.storage.sql.exec(`DELETE FROM dispatch_reservations`);
      await alarmInternals(inst).scheduleNext(at);
      return state.storage.getAlarm();
    });
    expect(armed).toBe(at);
  });
});
