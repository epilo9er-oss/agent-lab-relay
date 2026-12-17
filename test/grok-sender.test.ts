import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BOT_CONNECTIONS, routeByTarget } from "../src/bots/connections";
import {
  buildGrokReviewRequest,
  createGrokSender,
  grokConnectionFromEnv,
  interpretGrokResponse,
  validateGrokConnection,
  type HttpTransport,
} from "../src/bots/grok";
import { MOCK_GROK_CONNECTION } from "../src/bots/mock-grok";
import { OBSERVATION_WINDOW_MS, type DispatchRef, type DispatchSender } from "../src/dispatch";
import { renderRequestComment, type RegisteredRequest } from "../src/linear/config";
import { handleLinearEvent, type IntakeStore } from "../src/linear/intake";
import { MOCK_INTAKE_CONFIG, MOCK_ISSUE_ID } from "../src/linear/mock-fixture";
import { signLinearBody } from "../src/linear/signature";
import { RelayStore, type DispatchDeps, type DispatchReport } from "../src/relay-store";
import { takeBlockedAttempts } from "./setup";

// AGE-29: Grok Bot adapter. Every value is synthetic, and every transport
// here records the request instead of making it.
const CONFIG = MOCK_INTAKE_CONFIG;
const REQUEST = CONFIG.requests[0]!;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const COMMENT_ID = "00000000-0000-4000-8000-000000000001";
const PATH = "http://relay.test/v1/linear/events";
const WIRE_KEYS = ["v", "kind", "request_id", "issue", "comment_id", "thread_root_id", "expires_at"];

const REF: DispatchRef = {
  v: 1,
  kind: "review_request",
  requestId: "R-0000-0001",
  issueId: MOCK_ISSUE_ID,
  commentId: COMMENT_ID,
  threadRootId: COMMENT_ID,
  expiresAt: "2099-12-31T14:59:00.000Z",
  target: "Grok",
  attemptId: "00000000-0000-4000-8000-0000000000f1",
};

interface Captured {
  url: string;
  init: RequestInit;
}

function capture(status = 200): { transport: HttpTransport; calls: Captured[] } {
  const calls: Captured[] = [];
  return {
    calls,
    transport: async (url, init) => {
      calls.push({ url, init });
      return new Response(status === 204 ? null : "synthetic", { status });
    },
  };
}

let counter = 0;
function freshStore(label: string) {
  return env.RELAY_STORE.get(env.RELAY_STORE.idFromName(`grok-${label}-${++counter}`));
}
type Stub = ReturnType<typeof freshStore>;

function commentEvent(at: number): Record<string, unknown> {
  return {
    action: "create",
    type: "Comment",
    createdAt: new Date(at).toISOString(),
    organizationId: CONFIG.organizationId,
    webhookId: CONFIG.webhookId,
    webhookTimestamp: at,
    data: { id: COMMENT_ID, issueId: MOCK_ISSUE_ID, body: renderRequestComment(REQUEST) },
  };
}

async function deliver(event: Record<string, unknown>, store: IntakeStore) {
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
  return (await res.json()) as { outcome?: string };
}

const registered = (id: string) => CONFIG.requests.find((r) => r.requestId === id);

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

async function acceptRequest(store: Stub) {
  expect(await deliver(commentEvent(T0), store)).toEqual({ outcome: "accepted" });
}

async function onlyRequest(store: Stub) {
  const snap = await store.dispatchSnapshot();
  expect(snap.requests).toHaveLength(1);
  return { ...snap, request: snap.requests[0]! };
}

describe("Grok v1 review_request body", () => {
  it("carries exactly the request, issue, comment, root and expiry references", () => {
    const body = buildGrokReviewRequest(REF);
    expect(Object.keys(body)).toEqual(WIRE_KEYS);
    expect(body).toEqual({
      v: 1,
      kind: "review_request",
      request_id: "R-0000-0001",
      issue: MOCK_ISSUE_ID,
      comment_id: COMMENT_ID,
      thread_root_id: COMMENT_ID,
      expires_at: "2099-12-31T14:59:00.000Z",
    });
  });

  it("leaves out the target label, the attempt ID and anything else on the reference", () => {
    const extra = { ...REF, body: "comment text", secret: "x" } as unknown as DispatchRef;
    const text = JSON.stringify(buildGrokReviewRequest(extra));
    for (const leaked of [REF.attemptId, "Grok", "comment text", "secret", "target"]) {
      expect(text).not.toContain(leaked);
    }
  });
});

describe("Grok sender: one POST to the fixed URL", () => {
  it("posts the JSON body with the Bearer key to the configured URL and does not follow redirects", async () => {
    const { transport, calls } = capture(200);
    const outcome = await createGrokSender(MOCK_GROK_CONNECTION, transport).send(REF);
    expect(outcome).toEqual({ kind: "acknowledged" });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(MOCK_GROK_CONNECTION.url);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${MOCK_GROK_CONNECTION.bearerKey}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(buildGrokReviewRequest(REF));
  });

  it("no field of the reference can change the URL", async () => {
    const { transport, calls } = capture(200);
    const sender = createGrokSender(MOCK_GROK_CONNECTION, transport);
    await sender.send({ ...REF, target: "https://attacker.invalid/x", threadRootId: "https://attacker.invalid/y" });
    expect(calls.map((c) => c.url)).toEqual([MOCK_GROK_CONNECTION.url]);
  });

  it("a transport error is passed on (the store records it as a lost response)", async () => {
    const sender = createGrokSender(MOCK_GROK_CONNECTION, async () => {
      throw new Error("simulated connection reset");
    });
    await expect(sender.send(REF)).rejects.toThrow("simulated connection reset");
  });
});

describe("Grok answers: 200 is accepted, refusals are held, anything unclear needs a check", () => {
  it.each([
    [200, { kind: "acknowledged" }],
    [429, { kind: "refused", reason: "rate_limited" }],
    [400, { kind: "refused", reason: "http_400" }],
    [401, { kind: "refused", reason: "http_401" }],
    [403, { kind: "refused", reason: "http_403" }],
    [404, { kind: "refused", reason: "http_404" }],
    [500, { kind: "refused", reason: "http_500" }],
    [503, { kind: "refused", reason: "http_503" }],
    [599, { kind: "refused", reason: "http_599" }],
    [201, { kind: "unknown", reason: "unexpected_status_201" }],
    [202, { kind: "unknown", reason: "unexpected_status_202" }],
    [204, { kind: "unknown", reason: "unexpected_status_204" }],
    [302, { kind: "unknown", reason: "unexpected_status_302" }],
    [399, { kind: "unknown", reason: "unexpected_status_399" }],
    [0, { kind: "unknown", reason: "unexpected_status_0" }],
    [600, { kind: "unknown", reason: "unexpected_status_600" }],
  ])("HTTP %i -> %o", (status, expected) => {
    expect(interpretGrokResponse(status)).toEqual(expected);
  });
});

describe("Grok connection: fixed URL and a separate secret", () => {
  it("accepts the synthetic connection and a deployment-style env with fake values", () => {
    expect(validateGrokConnection(MOCK_GROK_CONNECTION)).toBe(MOCK_GROK_CONNECTION);
    expect(
      grokConnectionFromEnv({ GROK_WEBHOOK_URL: "https://grok-routine.invalid/hook", GROK_WEBHOOK_KEY: "fake-key-0123456789" }),
    ).toEqual({ url: "https://grok-routine.invalid/hook", bearerKey: "fake-key-0123456789" });
  });

  it.each([
    ["a missing URL and key", {}],
    ["a missing key", { GROK_WEBHOOK_URL: "https://grok-routine.invalid/hook" }],
    ["a short key", { GROK_WEBHOOK_URL: "https://grok-routine.invalid/hook", GROK_WEBHOOK_KEY: "short" }],
    ["a key with whitespace", { GROK_WEBHOOK_URL: "https://grok-routine.invalid/hook", GROK_WEBHOOK_KEY: "fake key 0123456789" }],
    ["an http URL", { GROK_WEBHOOK_URL: "http://grok-routine.invalid/hook", GROK_WEBHOOK_KEY: "fake-key-0123456789" }],
    ["credentials in the URL", { GROK_WEBHOOK_URL: "https://u:p@grok-routine.invalid/hook", GROK_WEBHOOK_KEY: "fake-key-0123456789" }],
    ["a fragment in the URL", { GROK_WEBHOOK_URL: "https://grok-routine.invalid/hook#x", GROK_WEBHOOK_KEY: "fake-key-0123456789" }],
    ["a URL that does not parse", { GROK_WEBHOOK_URL: "not a url", GROK_WEBHOOK_KEY: "fake-key-0123456789" }],
  ])("rejects %s before any send, without echoing the key", (_label, grokEnv) => {
    let message = "";
    try {
      grokConnectionFromEnv(grokEnv);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Invalid Grok connection: /);
    expect(message).not.toContain("fake-key-0123456789");
    expect(message).not.toContain("fake key 0123456789");
  });

  it("createGrokSender refuses an invalid connection up front", () => {
    expect(() => createGrokSender({ url: "http://grok-routine.invalid", bearerKey: "x" }, capture().transport)).toThrow(
      /Invalid Grok connection/,
    );
  });
});

describe("routing by target: connection, not organisational role", () => {
  it("Grok is a webhook connection and Muse is a signal connection", () => {
    expect(BOT_CONNECTIONS).toEqual({ Grok: "webhook", Muse: "signal" });
  });

  it.each(["Muse", "Other", "", "__proto__", "toString", "grok"])(
    "target %j without a webhook adapter is refused and nothing is sent",
    async (target) => {
      const { transport, calls } = capture(200);
      const grok = createGrokSender(MOCK_GROK_CONNECTION, transport);
      // Even an adapter registered under a signal label is not used.
      const sender = routeByTarget({ Grok: grok, Muse: grok });
      expect(await sender.send({ ...REF, target })).toEqual({ kind: "refused", reason: "no_connection" });
      expect(calls).toEqual([]);
    },
  );
});

describe("store + Grok adapter (local mock transport)", () => {
  it("an approved request is sent once as a v1 review_request; 200 is recorded as accepted, not done", async () => {
    const store = freshStore("normal");
    await acceptRequest(store);
    expect(await store.mockSendRequests()).toEqual([]);

    const report = await dispatch(store, T0);
    expect(report.sent).toEqual([REQUEST.requestId]);
    const wire = await store.mockSendRequests();
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({
      requestId: REQUEST.requestId,
      url: MOCK_GROK_CONNECTION.url,
      method: "POST",
      contentType: "application/json",
      authorization: "Bearer [redacted]",
    });
    expect(Object.keys(wire[0]!.body as object)).toEqual(WIRE_KEYS);
    expect(wire[0]!.body).toEqual({
      v: 1,
      kind: "review_request",
      request_id: REQUEST.requestId,
      issue: MOCK_ISSUE_ID,
      comment_id: COMMENT_ID,
      thread_root_id: COMMENT_ID,
      expires_at: new Date(Date.parse(REQUEST.expiresAt)).toISOString(),
    });
    // The stored record never holds the key.
    expect(JSON.stringify(wire)).not.toContain(MOCK_GROK_CONNECTION.bearerKey);

    const snap = await onlyRequest(store);
    expect(snap.request).toMatchObject({ status: "acknowledged", firstResultId: null, resultSeq: null });
    // Accepted is not a result: the sequence does not move.
    expect(snap.seq).toBe(0);
  });

  const failures: { label: string; sender: (inst: RelayStore) => DispatchSender; status: string; reason: string }[] = [
    {
      label: "429 rate limit",
      sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status: 429 })),
      status: "held",
      reason: "refused:rate_limited",
    },
    {
      label: "403 refusal",
      sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status: 403 })),
      status: "held",
      reason: "refused:http_403",
    },
    {
      label: "500 explicit failure",
      sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status: 500 })),
      status: "held",
      reason: "refused:http_500",
    },
    {
      label: "202 (not a clear acceptance)",
      sender: (inst) => inst.mockSender(() => T0, () => new Response(null, { status: 202 })),
      status: "needs_check",
      reason: "unexpected_status_202",
    },
    {
      label: "connection lost before an answer",
      sender: () =>
        createGrokSender(MOCK_GROK_CONNECTION, async () => {
          throw new Error("simulated connection reset");
        }),
      status: "needs_check",
      reason: "send_failed",
    },
    {
      label: "no answer before the timeout",
      sender: () => createGrokSender(MOCK_GROK_CONNECTION, () => new Promise<Response>(() => {})),
      status: "needs_check",
      reason: "send_timeout",
    },
  ];

  it.each(failures)("$label -> $status ($reason), never sent again", async ({ sender, status, reason }) => {
    const store = freshStore("fail");
    await acceptRequest(store);
    let calls = 0;
    const counted = (inst: RelayStore): DispatchSender => {
      const inner = sender(inst);
      return { send: (ref) => (calls++, inner.send(ref)) };
    };
    await dispatch(store, T0, { sender: counted, sendTimeoutMs: 20 });
    expect((await onlyRequest(store)).request).toMatchObject({ status, checkReason: reason });
    // A redelivery, a later pass and the end of the window send nothing more.
    expect(await deliver(commentEvent(T0 + 30_000), store)).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 30_000, { sender: counted });
    await dispatch(store, T0 + OBSERVATION_WINDOW_MS + 1, { sender: counted });
    expect(calls).toBe(1);
    const snap = await onlyRequest(store);
    expect(snap.request.status).toBe(status);
    expect(snap.seq).toBe(0);
  });

  it("unapproved requests reach no transport: unregistered, inactive, expired, or a target without a webhook", async () => {
    const lookups: [string, DispatchDeps["lookup"], string][] = [
      ["unregistered", () => undefined, "cancelled"],
      ["inactive", (id) => ({ ...registered(id)!, active: false }), "cancelled"],
      ["expired", (id) => ({ ...registered(id)!, expiresAt: new Date(T0 - 1).toISOString() }), "expired"],
      ["signal-only target", (id) => ({ ...registered(id)!, target: "Muse" }) as RegisteredRequest, "held"],
      ["unknown target", (id) => ({ ...registered(id)!, target: "Other" }) as RegisteredRequest, "held"],
    ];
    for (const [label, lookup, status] of lookups) {
      const store = freshStore(`unapproved-${label}`);
      await acceptRequest(store);
      await dispatch(store, T0, { lookup });
      expect(await store.mockSendRequests(), label).toEqual([]);
      expect((await onlyRequest(store)).request.status, label).toBe(status);
    }
  });

  it("duplicate prevention holds through the adapter: redeliveries and concurrent passes send once", async () => {
    const store = freshStore("dupes");
    await acceptRequest(store);
    expect(await deliver(commentEvent(T0 + 1_000), store)).toEqual({ outcome: "duplicate" });
    await Promise.all([dispatch(store, T0 + 2_000), dispatch(store, T0 + 2_000), dispatch(store, T0 + 2_000)]);
    expect(await deliver(commentEvent(T0 + 3_000), store)).toEqual({ outcome: "duplicate" });
    await dispatch(store, T0 + 4_000);
    expect(await store.mockSendRequests()).toHaveLength(1);
  });

  it("makes no network request: the recording transport replaces fetch and the guard sees 0 attempts", async () => {
    const store = freshStore("no-network");
    await acceptRequest(store);
    await dispatch(store, T0);
    expect(await store.mockSendRequests()).toHaveLength(1);
    expect(await takeBlockedAttempts()).toEqual([]);
  });
});
