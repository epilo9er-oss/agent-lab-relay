import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BOT_CONNECTIONS, routeByTarget } from "../src/bots/connections";
import { createGrokSender, type HttpTransport } from "../src/bots/grok";
import { MOCK_GROK_CONNECTION } from "../src/bots/mock-grok";
import type { DispatchRef, DispatchSender } from "../src/dispatch";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { RelayStore, type DispatchDeps } from "../src/relay-store";
import { takeBlockedAttempts } from "./setup";

// AGE-29 follow-up fixes R1, R2 and R4. Every value is synthetic; every
// transport records instead of sending.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const R2 = "00000000-0000-4000-8000-0000000000e2";
const MAX = Number.MAX_SAFE_INTEGER;
const PATH = "http://relay.test/v1/linear/events";

type Body = Record<string, unknown>;

let counter = 0;
function freshStore(label: string) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`age29-fix-${label}-${++counter}`));
}
type Stub = ReturnType<typeof freshStore>;

function commentEvent(at: number, data: Body = {}): Body {
  return {
    action: "create",
    type: "Comment",
    createdAt: new Date(at).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: at,
    data: { id: COMMENT_ID, issueId: MOCK_ISSUE_ID, body: renderRequestComment(REQUEST), ...data },
  };
}

function resultEvent(id: string, at: number): Body {
  const body = [
    `[Grok Bot | 공동 COO | 검토 결과 · 요청 ${REQUEST.requestId}]`,
    `요청 ID: ${REQUEST.requestId}`,
    `원댓글 ID: ${COMMENT_ID}`,
    "상태: 완료",
    "검토 결과: Check that color and sort order stay after the price filter is cleared.",
  ].join("\n");
  return commentEvent(at, { id, parentId: COMMENT_ID, body });
}

async function deliver(event: Body, store: IntakeStore) {
  const raw = JSON.stringify(event);
  const headers = new Headers({
    "linear-signature": await signLinearBody(raw, CONFIG.signingSecret),
    "linear-delivery": crypto.randomUUID(),
  });
  const res = await handleLinearEvent(new Request(PATH, { method: "POST", headers, body: raw }), {
    config: CONFIG,
    store,
    now: () => event.webhookTimestamp as number,
  });
  return { status: res.status, body: (await res.json()) as { outcome?: string; reason?: string } };
}

const registered = (id: string) => CONFIG.requests.find((r) => r.requestId === id);

function dispatch(
  store: Stub,
  now: number,
  opts: { sender?: (inst: RelayStore) => DispatchSender; lookup?: DispatchDeps["lookup"] } = {},
) {
  return runInDurableObject(store, (inst: RelayStore) =>
    inst.dispatchDue({
      sender: opts.sender ? opts.sender(inst) : inst.mockSender(() => now),
      lookup: opts.lookup ?? registered,
      now: () => now,
      sendTimeoutMs: 20,
    }),
  );
}

async function setSeq(store: Stub, seq: number) {
  await runInDurableObject(store, (_i: RelayStore, state) => {
    state.storage.sql.exec(`UPDATE result_signal SET seq = ? WHERE id = 1`, seq);
  });
}

async function accept(store: Stub) {
  expect((await deliver(commentEvent(T0), store)).body).toEqual({ outcome: "accepted" });
}

async function only(store: Stub) {
  const snap = await store.dispatchSnapshot();
  expect(snap.requests).toHaveLength(1);
  return { ...snap, request: snap.requests[0]! };
}

describe("R1: a result after held stays closed, a result after needs_check is confirmed", () => {
  it.each([429, 500, 503])("after HTTP %i (held) a valid result is result_after_close and seq stays", async (status) => {
    const store = freshStore(`held-${status}`);
    await accept(store);
    await setSeq(store, 41);
    await dispatch(store, T0, { sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status })) });
    expect((await only(store)).request.status).toBe("held");
    const res = await deliver(resultEvent(R1, T0 + 60_000), store);
    expect(res.body).toEqual({ outcome: "held", reason: "result_after_close" });
    const snap = await only(store);
    expect(snap.seq).toBe(41);
    expect(snap.request).toMatchObject({ status: "held", firstResultId: null });
    expect(snap.mockSends).toHaveLength(1);
  });

  it.each([
    ["a lost answer", () => createGrokSender(MOCK_GROK_CONNECTION, async () => { throw new Error("simulated reset"); }), "send_failed"],
    ["a timeout", () => createGrokSender(MOCK_GROK_CONNECTION, () => new Promise<Response>(() => {})), "send_timeout"],
    ["HTTP 202", (inst: RelayStore) => inst.mockSender(() => T0, () => new Response(null, { status: 202 })), "unexpected_status_202"],
  ] as const)("after %s (needs_check) a valid result before expiry is confirmed: seq +1, still sent once", async (_l, sender, reason) => {
    const store = freshStore("needs-check");
    await accept(store);
    await setSeq(store, 41);
    let calls = 0;
    await dispatch(store, T0, {
      sender: (inst) => {
        const inner = sender(inst);
        return { send: (ref: DispatchRef) => (calls++, inner.send(ref)) };
      },
    });
    expect((await only(store)).request).toMatchObject({ status: "needs_check", checkReason: reason });
    expect((await deliver(resultEvent(R1, T0 + 60_000), store)).body).toEqual({ outcome: "result_confirmed" });
    const snap = await only(store);
    expect(snap.seq).toBe(42);
    expect(snap.request).toMatchObject({ status: "result_confirmed", firstResultId: R1, resultSeq: 42 });
    expect(calls).toBe(1);
  });
});

describe("R2: at Number.MAX_SAFE_INTEGER every earlier result rule still applies", () => {
  it("a result before the send is held as result_before_send, the reservation is released and nothing is sent", async () => {
    const store = freshStore("max-before-send");
    await accept(store);
    await setSeq(store, MAX);
    expect((await deliver(resultEvent(R1, T0 + 1_000), store)).body).toEqual({ outcome: "held", reason: "result_before_send" });
    expect((await store.intakeSnapshot()).reservations).toEqual([]);
    await dispatch(store, T0 + 2_000);
    const snap = await only(store);
    expect(snap.request).toMatchObject({ status: "held", checkReason: "result_before_send" });
    expect(snap.mockSends).toEqual([]);
    expect(snap.seq).toBe(MAX);
  });

  it("a different result after the confirmed one keeps both IDs and holds as a duplicate result", async () => {
    const store = freshStore("max-second");
    await accept(store);
    await dispatch(store, T0);
    await setSeq(store, MAX - 1);
    expect((await deliver(resultEvent(R1, T0 + 60_000), store)).body).toEqual({ outcome: "result_confirmed" });
    expect((await deliver(resultEvent(R2, T0 + 70_000), store)).body).toEqual({ outcome: "held", reason: "duplicate_result" });
    const snap = await only(store);
    expect(snap.seq).toBe(MAX);
    expect(snap.request).toMatchObject({
      status: "duplicate_result_held",
      checkReason: "duplicate_result",
      firstResultId: R1,
      resultSeq: MAX,
      conflictResultId: R2,
    });
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1, R2]);
  });

  it("the same confirmed result again is a duplicate and changes nothing", async () => {
    const store = freshStore("max-same");
    await accept(store);
    await dispatch(store, T0);
    await setSeq(store, MAX - 1);
    await deliver(resultEvent(R1, T0 + 60_000), store);
    expect((await deliver(resultEvent(R1, T0 + 60_000), store)).body).toEqual({ outcome: "duplicate" });
    const snap = await only(store);
    expect(snap.seq).toBe(MAX);
    expect(snap.request).toMatchObject({ status: "result_confirmed", firstResultId: R1, conflictResultId: null });
  });

  it("a result after the request was held is result_after_close, not sequence_limit", async () => {
    const store = freshStore("max-after-close");
    await accept(store);
    await dispatch(store, T0, { sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status: 429 })) });
    await setSeq(store, MAX);
    expect((await deliver(resultEvent(R1, T0 + 60_000), store)).body).toEqual({ outcome: "held", reason: "result_after_close" });
    expect((await only(store)).seq).toBe(MAX);
  });

  it("a normal new result is held as sequence_limit with no partial confirmation, and again on redelivery", async () => {
    const store = freshStore("max-new");
    await accept(store);
    await dispatch(store, T0);
    await setSeq(store, MAX);
    for (const at of [T0 + 60_000, T0 + 61_000]) {
      expect((await deliver(resultEvent(R1, at), store)).body).toEqual({ outcome: "held", reason: "sequence_limit" });
      const snap = await only(store);
      expect(snap.seq).toBe(MAX);
      expect(snap.request).toMatchObject({ status: "acknowledged", firstResultId: null, resultSeq: null, conflictResultId: null });
      expect(snap.results).toEqual([]);
    }
  });
});

describe("R4: a webhook label without its own adapter is never sent to", () => {
  const TABLE = { Grok: "webhook", Ghost: "webhook" } as const;

  function capture(): { transport: HttpTransport; urls: string[] } {
    const urls: string[] = [];
    return { urls, transport: async (url) => (urls.push(url), new Response(null, { status: 200 })) };
  }

  const REF: DispatchRef = {
    v: 1,
    kind: "review_request",
    requestId: REQUEST.requestId,
    issueId: MOCK_ISSUE_ID,
    commentId: COMMENT_ID,
    threadRootId: COMMENT_ID,
    expiresAt: "2099-12-31T14:59:00.000Z",
    target: "Ghost",
    attemptId: "00000000-0000-4000-8000-0000000000f1",
  };

  it("is refused as no_connection and the other bot's adapter is not used instead", async () => {
    const { transport, urls } = capture();
    const sender = routeByTarget({ Grok: createGrokSender(MOCK_GROK_CONNECTION, transport) }, TABLE);
    expect(await sender.send(REF)).toEqual({ kind: "refused", reason: "no_connection" });
    expect(urls).toEqual([]);
    // The registered webhook label still goes through its own adapter.
    expect(await sender.send({ ...REF, target: "Grok" })).toEqual({ kind: "acknowledged" });
    expect(urls).toEqual([MOCK_GROK_CONNECTION.url]);
  });

  it("through the store: held with refused:no_connection, 0 mock sends, and none later", async () => {
    const store = freshStore("ghost");
    await accept(store);
    const ghost = (id: string) => ({ ...registered(id)!, target: "Ghost" }) as RegisteredRequest;
    const sender = (inst: RelayStore) => routeByTarget({ Grok: inst.mockSender(() => T0) }, TABLE);
    await dispatch(store, T0, { sender, lookup: ghost });
    expect((await only(store)).request).toMatchObject({ status: "held", checkReason: "refused:no_connection" });
    expect((await deliver(commentEvent(T0 + 30_000), store)).body).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 30_000, { sender, lookup: ghost });
    expect(await store.mockSendRequests()).toEqual([]);
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it("the production table is unchanged: no test label was added to it", () => {
    expect(BOT_CONNECTIONS).toEqual({ Grok: "webhook", Muse: "signal" });
  });
});
