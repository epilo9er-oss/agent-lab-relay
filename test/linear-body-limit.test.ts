import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { MAX_WEBHOOK_BODY_BYTES, readBodyWithLimit } from "../src/linear/body";
import { renderRequestComment } from "../src/linear/config";
import type { RelayCommentEvent } from "../src/linear/event";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";

// All values below are synthetic. Nothing here reaches Linear or a reviewer.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-0000000000c1";
const PATH = "http://relay.test/v1/linear/events";
const LIMIT = MAX_WEBHOOK_BODY_BYTES;
const enc = new TextEncoder();

type Body = Record<string, unknown>;

function commentEvent(extra: Body = {}, data: Body = {}): Body {
  return {
    action: "create",
    type: "Comment",
    createdAt: new Date(T0 - 250).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: T0,
    url: "https://linear.invalid/issue/AGE-00#comment-1",
    data: {
      id: COMMENT_ID,
      issueId: MOCK_ISSUE_ID,
      body: renderRequestComment(REQUEST),
      userId: "00000000-0000-4000-8000-0000000000d1",
      ...data,
    },
    ...extra,
  };
}

/** A valid request delivery padded with an unused top-level field to exactly `size` bytes. */
function paddedBody(size: number): Uint8Array<ArrayBuffer> {
  const base = enc.encode(JSON.stringify(commentEvent({ pad: "" }))).byteLength;
  const bytes = enc.encode(JSON.stringify(commentEvent({ pad: "x".repeat(size - base) })));
  expect(bytes.byteLength).toBe(size);
  return bytes;
}

/** Streams `bytes` in chunks of `chunkSize`; the runtime then sends no Content-Length of its own. */
function streamOf(bytes: Uint8Array, chunkSize = 4096) {
  const stats = { pulls: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      stats.pulls++;
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
    cancel() {
      stats.cancelled = true;
    },
  });
  return { stream, stats };
}

/** A store that counts every call and saves nothing. */
function countingStore() {
  const calls = { claim: 0, recordReceipt: 0 };
  const store: IntakeStore = {
    claim: async () => {
      calls.claim++;
      return { outcome: "accepted" };
    },
    recordReceipt: async () => {
      calls.recordReceipt++;
    },
  };
  return { store, calls };
}

interface SendOptions {
  /**
   * Content-Length header to set. undefined sends none of our own (the
   * test runtime adds none for an in-memory body either); null also
   * asserts that none is present.
   */
  contentLength?: string | null;
  stream?: boolean;
  chunkSize?: number;
  /** Send this stream as the body instead of `bytes`. */
  bodyStream?: ReadableStream<Uint8Array>;
  signature?: string;
}

async function send(bytes: Uint8Array<ArrayBuffer>, opts: SendOptions = {}) {
  const { store, calls } = countingStore();
  const events: RelayCommentEvent[] = [];
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "linear-signature": opts.signature ?? (await signLinearBody(bytes.buffer, CONFIG.signingSecret)),
    "linear-delivery": "dlv-size-1",
  });
  if (typeof opts.contentLength === "string") headers.set("content-length", opts.contentLength);
  const streamed = opts.stream ? streamOf(bytes, opts.chunkSize) : null;
  const body = opts.bodyStream ?? (streamed ? streamed.stream : bytes);
  const request = new Request(PATH, { method: "POST", headers, body });
  // The header the intake sees is the one the test meant to send.
  if (opts.contentLength === null) expect(request.headers.get("content-length")).toBeNull();
  if (typeof opts.contentLength === "string") expect(request.headers.get("content-length")).toBe(opts.contentLength);
  const res = await handleLinearEvent(request, {
    config: CONFIG,
    store,
    now: () => T0,
    onEvent: (e) => events.push(e),
  });
  return { status: res.status, body: (await res.json()) as Body, calls, events, stats: streamed?.stats };
}

const NOTHING_DONE = { claim: 0, recordReceipt: 0 };

describe("body-size limit: boundary", () => {
  it("uses 64 KiB", () => {
    expect(LIMIT).toBe(65_536);
  });

  it.each([
    ["limit - 1", LIMIT - 1, 200],
    ["exactly the limit", LIMIT, 200],
    ["limit + 1", LIMIT + 1, 413],
  ])("%s (%i bytes) with a correct Content-Length -> status %i", async (_label, size, status) => {
    const res = await send(paddedBody(size), { contentLength: String(size) });
    expect(res.status).toBe(status);
    if (status === 200) {
      expect(res.body).toEqual({ outcome: "accepted" });
      expect(res.calls).toEqual({ claim: 1, recordReceipt: 0 });
    } else {
      expect(res.body).toEqual({ error: "body_too_large" });
      expect(res.calls).toEqual(NOTHING_DONE);
      expect(res.events).toEqual([]);
    }
  });

  it.each([
    ["limit - 1", LIMIT - 1, 200],
    ["exactly the limit", LIMIT, 200],
    ["limit + 1", LIMIT + 1, 413],
  ])("%s (%i bytes) streamed without Content-Length -> status %i", async (_label, size, status) => {
    const res = await send(paddedBody(size), { stream: true, contentLength: null });
    expect(res.status).toBe(status);
    expect(res.calls.claim).toBe(status === 200 ? 1 : 0);
    expect(res.calls.recordReceipt).toBe(0);
  });
});

describe("body-size limit: Content-Length cannot be trusted", () => {
  it("counts read bytes when the header understates the size", async () => {
    const res = await send(paddedBody(LIMIT + 1), { stream: true, contentLength: "100" });
    expect(res).toMatchObject({ status: 413, calls: NOTHING_DONE });
  });

  it.each(["abc", "-1", "1e3", "12.5", "0x10", ""])(
    "ignores a malformed Content-Length %j: within the limit is accepted",
    async (value) => {
      const res = await send(paddedBody(1_000), { stream: true, contentLength: value });
      expect(res).toMatchObject({ status: 200, body: { outcome: "accepted" } });
    },
  );

  it.each(["abc", "-1", "1e3", "12.5", "0x10", ""])(
    "ignores a malformed Content-Length %j: over the limit is still 413",
    async (value) => {
      const res = await send(paddedBody(LIMIT + 1), { stream: true, contentLength: value });
      expect(res).toMatchObject({ status: 413, calls: NOTHING_DONE });
    },
  );

  it("accepts a body within the limit even when the header overstates it (but not past the limit)", async () => {
    const res = await send(paddedBody(1_000), { stream: true, contentLength: String(LIMIT) });
    expect(res).toMatchObject({ status: 200, body: { outcome: "accepted" } });
  });

  it("refuses a declared length over the limit before reading anything", async () => {
    const res = await send(paddedBody(1_000), { stream: true, contentLength: String(LIMIT + 1) });
    expect(res).toMatchObject({ status: 413, calls: NOTHING_DONE });
    // ReadableStream may pull once on construction; nothing is read by the intake.
    expect(res.stats!.pulls).toBeLessThanOrEqual(1);
    expect(res.stats!.cancelled).toBe(true);
  });

  it("refuses an absurd declared length without reading", async () => {
    const res = await send(paddedBody(1_000), { stream: true, contentLength: "99999999999999999999999" });
    expect(res).toMatchObject({ status: 413, calls: NOTHING_DONE });
  });
});

describe("body-size limit: memory", () => {
  it("stops reading and cancels the stream soon after the limit, not at the end of the body", async () => {
    const big = new Uint8Array(4 * 1024 * 1024).fill(0x20); // 4 MiB of spaces
    const chunk = 4096;
    const { stream, stats } = streamOf(big, chunk);
    const result = await readBodyWithLimit(new Request(PATH, { method: "POST", body: stream }));
    expect(result).toEqual({ ok: false, reason: "too_large", declared: false });
    expect(stats.cancelled).toBe(true);
    // At most the limit plus one chunk is ever read (plus the stream's own read-ahead).
    expect(stats.pulls).toBeLessThanOrEqual(LIMIT / chunk + 3);
  });

  it("returns an empty body for a request without one", async () => {
    const result = await readBodyWithLimit(new Request(PATH, { method: "POST" }));
    expect(result.ok && result.bytes.byteLength).toBe(0);
  });
});

describe("body-size limit: stream read failure", () => {
  it("answers 400 unreadable_body when the stream errors partway, with no save, event, or send", async () => {
    const bytes = paddedBody(2_000);
    let pulls = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        // First chunk arrives, then the connection fails before the rest.
        if (pulls++ === 0) controller.enqueue(bytes.slice(0, 1_000));
        else controller.error(new Error("simulated connection reset"));
      },
    });
    // The signature is valid for the full body, so only the read failure can refuse it.
    const res = await send(bytes, { bodyStream: failing, contentLength: null });
    expect(res).toMatchObject({ status: 400, body: { error: "unreadable_body" }, calls: NOTHING_DONE });
    expect(res.events).toEqual([]);
    // Sends: the network guard in test/setup.ts fails the test on any outbound attempt.
  });
});

describe("body-size limit: raw bytes for the signature", () => {
  it("returns exactly the bytes sent, across odd chunk boundaries", async () => {
    const raw = enc.encode('{ "a" :\t"검토 요청 ✓",\r\n "b": "\\u00e9\\n" }');
    const { stream } = streamOf(raw, 3); // splits multi-byte characters
    const result = await readBodyWithLimit(new Request(PATH, { method: "POST", body: stream }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(new Uint8Array(result.bytes)).toEqual(raw);
  });

  it("verifies the signature on the original bytes after a chunked read", async () => {
    // Unusual spacing and Korean text: re-serialising would change the bytes.
    const json = JSON.stringify(commentEvent({ note: "검토 요청" }), null, 3).replace(/\n/g, "\r\n");
    const res = await send(enc.encode(json), { stream: true, chunkSize: 5, contentLength: null });
    expect(res).toMatchObject({ status: 200, body: { outcome: "accepted" } });
  });

  it("still answers 401 for a bad signature within the limit, and saves nothing", async () => {
    const res = await send(paddedBody(LIMIT), { signature: "0".repeat(64) });
    expect(res).toMatchObject({ status: 401, body: { error: "invalid_signature" }, calls: NOTHING_DONE });
  });

  it("answers 413 before the signature check for an oversized unsigned body", async () => {
    const res = await send(paddedBody(LIMIT + 1), { signature: "not-a-signature" });
    expect(res).toMatchObject({ status: 413, calls: NOTHING_DONE });
  });
});

describe("internal event format", () => {
  const KEYS = [
    "body",
    "commentId",
    "deliveryId",
    "eventCreatedAt",
    "issueId",
    "kind",
    "organizationId",
    "parentCommentId",
    "receivedAt",
    "source",
    "webhookId",
    "webhookTimestamp",
  ];

  it("builds the full event for an accepted delivery", async () => {
    const res = await send(enc.encode(JSON.stringify(commentEvent())));
    expect(res.status).toBe(200);
    expect(res.events).toEqual([
      {
        source: "linear",
        deliveryId: "dlv-size-1",
        webhookId: CONFIG.webhookId,
        organizationId: CONFIG.organizationId,
        kind: "comment.create",
        issueId: MOCK_ISSUE_ID,
        commentId: COMMENT_ID,
        parentCommentId: null,
        body: renderRequestComment(REQUEST),
        webhookTimestamp: T0,
        eventCreatedAt: new Date(T0 - 250).toISOString(),
        receivedAt: new Date(T0).toISOString(),
      },
    ]);
  });

  it("carries only Linear and relay fields: no bot, reviewer, or credential fields", async () => {
    // Extra payload fields, such as actor or a reviewer name in the body, are not copied.
    const res = await send(enc.encode(JSON.stringify(commentEvent({ actor: { id: "x", name: "Bot" }, token: "fake" }))));
    expect(Object.keys(res.events[0]!).sort()).toEqual(KEYS);
    expect(JSON.stringify(res.events[0])).not.toMatch(/fake|actor|"target"|signingSecret/);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["unparseable", "yesterday"],
    ["wrong type", 1766188800000],
  ])("eventCreatedAt is null when createdAt is %s, and the delivery is still accepted", async (_label, createdAt) => {
    const event = commentEvent({ createdAt });
    if (createdAt === undefined) delete event.createdAt;
    const res = await send(enc.encode(JSON.stringify(event)));
    expect(res.status).toBe(200);
    expect(res.events[0]!.eventCreatedAt).toBeNull();
  });

  it.each([
    ["parentId missing", {}],
    ["parentId null", { parentId: null }],
  ])("parentCommentId is null when %s", async (_label, data) => {
    const res = await send(enc.encode(JSON.stringify(commentEvent({}, data))));
    expect(res.events[0]!.parentCommentId).toBeNull();
  });

  it.each([
    { label: "webhookTimestamp missing", extra: { webhookTimestamp: undefined }, status: 400 },
    { label: "webhookTimestamp null", extra: { webhookTimestamp: null }, status: 400 },
    { label: "webhookTimestamp a string", extra: { webhookTimestamp: String(T0) }, status: 400 },
  ])("no event when $label -> status $status", async ({ extra, status }) => {
    const res = await send(enc.encode(JSON.stringify(commentEvent(extra))));
    expect(res.status).toBe(status);
    expect(res.events).toEqual([]);
    expect(res.calls).toEqual(NOTHING_DONE);
  });

  it.each([
    ["issueId missing", { issueId: undefined }],
    ["issueId null", { issueId: null }],
    ["commentId null", { id: null }],
    ["commentId empty", { id: "" }],
    ["body null", { body: null }],
  ])("no event when %s: held, only a receipt is kept", async (_label, data) => {
    const res = await send(enc.encode(JSON.stringify(commentEvent({}, data))));
    expect(res).toMatchObject({ status: 200, body: { outcome: "held", reason: "ambiguous_comment" } });
    expect(res.events).toEqual([]);
    expect(res.calls).toEqual({ claim: 0, recordReceipt: 1 });
  });

  it("no event for a reply: ignored", async () => {
    const res = await send(enc.encode(JSON.stringify(commentEvent({}, { parentId: COMMENT_ID }))));
    expect(res.body).toEqual({ outcome: "ignored", reason: "not_top_level" });
    expect(res.events).toEqual([]);
  });
});

describe("body-size limit through the Worker", () => {
  it("answers 413 in local mock mode without touching storage", async () => {
    const untouchable = new Proxy({}, {
      get(_t, prop) {
        throw new Error(`RELAY_STORE.${String(prop)} used for a rejected body`);
      },
    }) as Env["RELAY_STORE"];
    const bytes = paddedBody(LIMIT + 1);
    const req = new Request(PATH, {
      method: "POST",
      headers: { "linear-signature": await signLinearBody(bytes.buffer, CONFIG.signingSecret), "linear-delivery": "dlv-w" },
      body: bytes,
    }) as Parameters<typeof worker.fetch>[0];
    const res = await worker.fetch(req, { ...env, RELAY_STORE: untouchable });
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "body_too_large" });
  });
});
