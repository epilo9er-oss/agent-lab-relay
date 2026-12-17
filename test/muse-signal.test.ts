import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { renderRequestComment } from "../src/linear/config";
import { looksLikeConfirmation } from "../src/linear/confirmation";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { looksLikeResult } from "../src/linear/result";
import { signLinearBody } from "../src/linear/signature";
import { handleMuseSignal, isPublishableSeq, type SignalSource } from "../src/muse-signal";
import { RelayStore, SIGNAL_BURST, SIGNAL_REFILL_MS, type SignalRead } from "../src/relay-store";
import { takeBlockedAttempts } from "./setup";

// AGE-29: Muse's public sequence and the PM confirmation reply. Every value
// is synthetic.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const M1 = "00000000-0000-4000-8000-0000000000e7";
const M2 = "00000000-0000-4000-8000-0000000000e8";
const PATH = "http://relay.test/v1/linear/events";
const SIGNAL_URL = "http://relay.test/v1/muse/signal";

type Body = Record<string, unknown>;

let counter = 0;
function freshStore(label: string) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`signal-${label}-${++counter}`));
}
type Stub = ReturnType<typeof freshStore>;

/** The handler backed by one store, with an injected clock. */
function read(store: Stub, now: number, init?: RequestInit, url = SIGNAL_URL) {
  return handleMuseSignal(new Request(url, init), { readSignal: (t) => store.readSignal(t) }, () => now);
}

function fake(result: SignalRead | (() => Promise<SignalRead>)): SignalSource {
  return { readSignal: typeof result === "function" ? result : async () => result };
}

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

function resultBody(header = "[Grok Bot | 공동 COO | 검토 결과 · 요청 R-0000-0001]"): string {
  return [
    header,
    `요청 ID: ${REQUEST.requestId}`,
    `원댓글 ID: ${COMMENT_ID}`,
    "상태: 완료",
    "검토 결과: Check that color and sort order stay after the price filter is cleared.",
  ].join("\n");
}

const CONFIRMATION_HEADER = "[Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001]";

/** A PM confirmation reply. Its later lines deliberately repeat the result fields. */
function confirmationBody(header = CONFIRMATION_HEADER): string {
  return [
    header,
    `요청 ID: ${REQUEST.requestId}`,
    `원댓글 ID: ${COMMENT_ID}`,
    "상태: 완료",
    "검토 결과: The Grok result matches the approved question.",
  ].join("\n");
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
  return { status: res.status, body: (await res.json()) as { outcome?: string; reason?: string; error?: string } };
}

async function setSeq(store: Stub, seq: number) {
  await runInDurableObject(store, (_i: RelayStore, state) => {
    state.storage.sql.exec(`UPDATE result_signal SET seq = ? WHERE id = 1`, seq);
  });
}

/** Request accepted, sent through the mock Grok adapter, and acknowledged. */
async function sentRequest(store: Stub) {
  expect((await deliver(commentEvent(T0), store)).body).toEqual({ outcome: "accepted" });
  await runInDurableObject(store, (inst: RelayStore) =>
    inst.dispatchDue({
      sender: inst.mockSender(() => T0),
      lookup: (id) => CONFIG.requests.find((r) => r.requestId === id),
      now: () => T0,
    }),
  );
}

async function confirmResult(store: Stub, at = T0 + 60_000) {
  const res = await deliver(commentEvent(at, { id: R1, parentId: COMMENT_ID, body: resultBody() }), store);
  expect(res.body).toEqual({ outcome: "result_confirmed" });
}

describe("GET /v1/muse/signal: only v and seq", () => {
  it("answers exactly {\"v\":1,\"seq\":0} for a fresh store, with Cache-Control: no-store", async () => {
    const res = await read(freshStore("fresh"), T0);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"v":1,"seq":0}');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("exposes no pending state, IDs, text or keys while a request is open or after its result", async () => {
    const store = freshStore("no-leak");
    await sentRequest(store);
    const open = await (await read(store, T0 + 1_000)).text();
    await confirmResult(store);
    const confirmed = await (await read(store, T0 + 61_000)).text();
    expect(JSON.parse(open)).toEqual({ v: 1, seq: 0 });
    expect(JSON.parse(confirmed)).toEqual({ v: 1, seq: 1 });
    for (const text of [open, confirmed]) {
      expect(Object.keys(JSON.parse(text))).toEqual(["v", "seq"]);
      for (const secret of [
        "pending",
        REQUEST.requestId,
        MOCK_ISSUE_ID,
        COMMENT_ID,
        R1,
        CONFIG.organizationId,
        CONFIG.webhookId,
        CONFIG.signingSecret,
        "fake-grok-key-for-local-mock",
        REQUEST.question,
      ]) {
        expect(text).not.toContain(secret);
      }
    }
  });

  it("ignores the query string", async () => {
    const res = await read(freshStore("query"), T0, undefined, `${SIGNAL_URL}?pending=1&issue=${MOCK_ISSUE_ID}`);
    expect(await res.text()).toBe('{"v":1,"seq":0}');
  });

  it.each(["POST", "PUT", "DELETE", "PATCH", "HEAD"])("%s is 405 with Allow: GET and reads nothing", async (method) => {
    let reads = 0;
    const res = await handleMuseSignal(
      new Request(SIGNAL_URL, { method }),
      fake(async () => (reads++, { ok: true, seq: 1 })),
      () => T0,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(reads).toBe(0);
  });

  it("reading never changes the sequence", async () => {
    const store = freshStore("read-only");
    await setSeq(store, 7);
    for (let i = 0; i < SIGNAL_BURST; i++) expect(await (await read(store, T0)).text()).toBe('{"v":1,"seq":7}');
    expect((await store.dispatchSnapshot()).seq).toBe(7);
  });
});

describe("seq is a non-negative safe integer", () => {
  it.each([0, 1, 42, Number.MAX_SAFE_INTEGER])("publishes %s", async (seq) => {
    const res = await handleMuseSignal(new Request(SIGNAL_URL), fake({ ok: true, seq }), () => T0);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`{"v":1,"seq":${seq}}`);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "3", null])(
    "refuses to publish %s: 503, no seq in the body, no-store",
    async (seq) => {
      const res = await handleMuseSignal(
        new Request(SIGNAL_URL),
        fake({ ok: true, seq: seq as number }),
        () => T0,
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "signal_unavailable" });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(isPublishableSeq(seq)).toBe(false);
    },
  );

  it("a store failure is 503 with no detail", async () => {
    const res = await handleMuseSignal(
      new Request(SIGNAL_URL),
      fake(async () => {
        throw new Error("internal detail that must not leak");
      }),
      () => T0,
    );
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"error":"signal_unavailable"}');
  });

  it("one below the limit still confirms, reaching exactly MAX_SAFE_INTEGER", async () => {
    const store = freshStore("max-seq-minus-one");
    await sentRequest(store);
    await setSeq(store, Number.MAX_SAFE_INTEGER - 1);
    await confirmResult(store);
    expect(await (await read(store, T0 + 61_000)).text()).toBe(`{"v":1,"seq":${Number.MAX_SAFE_INTEGER}}`);
  });

  it("the store never raises seq past the safe range: the result is held and the signal keeps the old value", async () => {
    const store = freshStore("max-seq");
    await sentRequest(store);
    await setSeq(store, Number.MAX_SAFE_INTEGER);
    const res = await deliver(commentEvent(T0 + 60_000, { id: R1, parentId: COMMENT_ID, body: resultBody() }), store);
    expect(res).toEqual({ status: 200, body: { outcome: "held", reason: "sequence_limit" } });
    const snap = await store.dispatchSnapshot();
    expect(snap.seq).toBe(Number.MAX_SAFE_INTEGER);
    expect(snap.requests[0]).toMatchObject({ status: "acknowledged", firstResultId: null });
    expect(snap.results).toEqual([]);
    expect(await (await read(store, T0 + 61_000)).text()).toBe(`{"v":1,"seq":${Number.MAX_SAFE_INTEGER}}`);
  });
});

describe("excessive polling is limited", () => {
  it(`allows a burst of ${SIGNAL_BURST}, then 429 with Retry-After and no seq`, async () => {
    const store = freshStore("burst");
    for (let i = 0; i < SIGNAL_BURST; i++) expect((await read(store, T0)).status).toBe(200);
    const limited = await read(store, T0);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe(String(SIGNAL_REFILL_MS / 1000));
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(await limited.text()).toBe('{"error":"rate_limited"}');
  });

  it("refills one read per interval, never above the burst size", async () => {
    const store = freshStore("refill");
    for (let i = 0; i < SIGNAL_BURST; i++) await read(store, T0);
    expect((await read(store, T0 + SIGNAL_REFILL_MS - 1)).status).toBe(429);
    expect((await read(store, T0 + SIGNAL_REFILL_MS - 1)).headers.get("retry-after")).toBe("1");
    expect((await read(store, T0 + SIGNAL_REFILL_MS)).status).toBe(200);
    expect((await read(store, T0 + SIGNAL_REFILL_MS)).status).toBe(429);
    // After a long pause the bucket is full again, but only up to the burst.
    const later = T0 + 100 * SIGNAL_REFILL_MS;
    for (let i = 0; i < SIGNAL_BURST; i++) expect((await read(store, later)).status).toBe(200);
    expect((await read(store, later)).status).toBe(429);
  });

  it("Muse's 60-second polling is never limited", async () => {
    const store = freshStore("muse-poll");
    for (let i = 0; i < 30; i++) expect((await read(store, T0 + i * 60_000)).status).toBe(200);
  });

  it("a limited read touches no table", async () => {
    const store = freshStore("limited-no-sql");
    for (let i = 0; i < SIGNAL_BURST; i++) await read(store, T0);
    await runInDurableObject(store, async (inst: RelayStore, state) => {
      state.storage.sql.exec(`DROP TABLE result_signal`);
      expect(await inst.readSignal(T0)).toEqual({ ok: false, retryAfterSeconds: SIGNAL_REFILL_MS / 1000 });
    });
  });
});

describe("Muse's confirmation reply never changes the sequence", () => {
  it("after the result: recorded as confirmation_reply, seq and the confirmed result stay", async () => {
    const store = freshStore("confirm-after");
    await sentRequest(store);
    await setSeq(store, 41);
    await confirmResult(store);
    expect((await store.dispatchSnapshot()).seq).toBe(42);

    for (const [id, at] of [[M1, T0 + 120_000], [M1, T0 + 130_000], [M2, T0 + 140_000]] as const) {
      const res = await deliver(commentEvent(at, { id, parentId: COMMENT_ID, body: confirmationBody() }), store);
      expect(res).toEqual({ status: 200, body: { outcome: "ignored", reason: "confirmation_reply" } });
    }
    const snap = await store.dispatchSnapshot();
    expect(snap.seq).toBe(42);
    expect(snap.requests[0]).toMatchObject({ status: "result_confirmed", firstResultId: R1, resultSeq: 42, conflictResultId: null });
    expect(snap.results.map((r) => r.resultCommentId)).toEqual([R1]);
    const receipts = (await store.intakeSnapshot()).receipts.filter((r) => r.reason === "confirmation_reply");
    expect(receipts.map((r) => [r.commentId, r.requestId])).toEqual([
      [M1, REQUEST.requestId],
      [M1, REQUEST.requestId],
      [M2, REQUEST.requestId],
    ]);
    expect(await (await read(store, T0 + 150_000)).text()).toBe('{"v":1,"seq":42}');
  });

  it("before any result: still only recorded; the request is neither confirmed nor held", async () => {
    const store = freshStore("confirm-before");
    await sentRequest(store);
    const res = await deliver(commentEvent(T0 + 30_000, { id: M1, parentId: COMMENT_ID, body: confirmationBody() }), store);
    expect(res.body).toEqual({ outcome: "ignored", reason: "confirmation_reply" });
    const snap = await store.dispatchSnapshot();
    expect(snap.seq).toBe(0);
    expect(snap.requests[0]).toMatchObject({ status: "acknowledged", checkReason: null });
    expect(snap.results).toEqual([]);
    // The real result still confirms normally afterwards.
    await confirmResult(store);
    expect((await store.dispatchSnapshot()).seq).toBe(1);
  });

  it("why the format matters: a Muse reply that reused the result header would count as a second result", async () => {
    const store = freshStore("wrong-header");
    await sentRequest(store);
    await confirmResult(store);
    const wrong = resultBody("[Muse | 공동 COO · PM | 검토 결과 · 요청 R-0000-0001]");
    const res = await deliver(commentEvent(T0 + 120_000, { id: M1, parentId: COMMENT_ID, body: wrong }), store);
    expect(res.body).toEqual({ outcome: "held", reason: "duplicate_result" });
    expect((await store.dispatchSnapshot()).requests[0]!.status).toBe("duplicate_result_held");
  });
});

describe("confirmation header and result header cannot be confused", () => {
  const grokHeader = "[Grok Bot | 공동 COO | 검토 결과 · 요청 R-0000-0001]";

  it("each header matches only its own parser", () => {
    expect(looksLikeResult(grokHeader)).toBe(true);
    expect(looksLikeConfirmation(grokHeader)).toBe(false);
    expect(looksLikeConfirmation(CONFIRMATION_HEADER)).toBe(true);
    expect(looksLikeResult(CONFIRMATION_HEADER)).toBe(false);
    expect(looksLikeResult(confirmationBody())).toBe(false);
    expect(looksLikeConfirmation(resultBody())).toBe(false);
  });

  it.each([
    "[Muse | 공동 COO · PM | 확인 · 요청 R-0000-0001]",
    "[Muse | 공동 COO · PM | 검토 결과 확인 · 요청 R-0000-0001]",
    "[Muse | 공동 COO · PM | PM 확인 · 검토 결과 · 요청 R-0000-0001]",
    "[Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001] ",
    "[Muse | PM 확인 · 요청 R-0000-0001]",
    "[Muse | 공동 COO · PM | PM 확인 · 요청 R-1]",
    " [Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001]",
  ])("near miss %j is neither a confirmation nor a result", (header) => {
    expect(looksLikeConfirmation(header)).toBe(false);
    expect(looksLikeResult(header)).toBe(false);
  });

  it("a confirmation with CRLF line endings is still a confirmation", () => {
    expect(looksLikeConfirmation(confirmationBody().replace(/\n/g, "\r\n"))).toBe(true);
  });
});

describe("Worker route", () => {
  it("serves the signal in local mock mode through the Worker, with no network request", async () => {
    const res = await exports.default.fetch(SIGNAL_URL);
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object)).toEqual(["v", "seq"]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await takeBlockedAttempts()).toEqual([]);
  });

  it.each([undefined, "production", ""])("is 404 and opens no store when RELAY_MODE is %j", async (mode) => {
    const untouchable = new Proxy(
      {},
      {
        get(_t, prop) {
          throw new Error(`RELAY_STORE.${String(prop)} used outside local mock mode`);
        },
      },
    );
    const gatedEnv = { ...env, RELAY_MODE: mode, RELAY_STORE: untouchable } as unknown as Env;
    const res = await worker.fetch(new Request(SIGNAL_URL) as Parameters<typeof worker.fetch>[0], gatedEnv);
    expect(res.status).toBe(404);
  });
});
