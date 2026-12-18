import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_SEND_TIMEOUT_MS,
  OBSERVATION_WINDOW_MS,
  type DispatchRef,
  type DispatchSender,
  type RequestStatus,
  type SendOutcome,
} from "./dispatch";
import { routeByTarget } from "./bots/connections";
import { createGrokSender, type HttpTransport } from "./bots/grok";
import { FIELD_GROK_MODE, loadFieldGrokSetup } from "./bots/grok-field";
import { FIELD_MUSE_MODE, loadFieldMuseSetup } from "./bots/muse-field";
import { MOCK_GROK_CONNECTION } from "./bots/mock-grok";
import type { RegisteredRequest } from "./linear/config";
import type {
  ClaimOutcome,
  IntakeClaim,
  IntakeReceipt,
  ResultHoldReason,
  ResultOutcome,
  ResultSubmission,
} from "./linear/intake";
import { MOCK_INTAKE_CONFIG } from "./linear/mock-fixture";
import type { DeliveryObservation, StaleDeliveryRecord } from "./linear/observe";
import { RESULT_COMPLETE } from "./linear/result";

/**
 * Payloads cross the Durable Object RPC boundary as JSON text, which keeps
 * the RPC types simple and matches how they are stored.
 */
export interface MockEventInput {
  id: string;
  kind: string;
  payloadJson: string;
}

export interface StoredEvent {
  id: string;
  kind: string;
  payloadJson: string;
  receivedAt: string;
}

export interface IntakeRequestRow {
  requestId: string;
  issueId: string;
  commentId: string;
  rootId: string;
  status: string;
  firstDeliveryId: string;
  createdAt: string;
}

export interface DispatchReservationRow {
  requestId: string;
  dueAt: string;
  createdAt: string;
}

export interface IntakeReceiptRow {
  deliveryId: string;
  receivedAt: string;
  outcome: string;
  reason: string | null;
  requestId: string | null;
  commentId: string | null;
}

export interface IntakeSnapshot {
  requests: IntakeRequestRow[];
  reservations: DispatchReservationRow[];
  receipts: IntakeReceiptRow[];
}

/** Send-step view of one request, for tests and local inspection. */
export interface DispatchRow {
  requestId: string;
  status: RequestStatus;
  expiresAt: string | null;
  sendAttemptId: string | null;
  sendStartedAt: string | null;
  acknowledgedAt: string | null;
  checkReason: string | null;
  stateChangedAt: string | null;
  firstResultId: string | null;
  resultSeq: number | null;
  conflictResultId: string | null;
  conflictAt: string | null;
}

export interface DispatchAttemptRow {
  requestId: string;
  attemptId: string;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  /** True when the outcome arrived after the request had already moved on. */
  late: boolean;
}

export interface DispatchSnapshot {
  requests: DispatchRow[];
  attempts: DispatchAttemptRow[];
  /** Result comment IDs seen per request (valid ones only), in arrival order. */
  results: { requestId: string; resultCommentId: string; firstSeenAt: string }[];
  /** Synthetic sends made by the local mock sender. */
  mockSends: { requestId: string; attemptId: string; sentAt: string }[];
  /** Current result sequence (the value a later signal would publish). */
  seq: number;
}

export interface DispatchDeps {
  /** null turns sending off: nothing is claimed and nothing is sent. */
  sender: DispatchSender | null;
  /** Current registration of a request, looked up again right before sending. */
  lookup: (requestId: string) => RegisteredRequest | undefined;
  now: () => number;
  sendTimeoutMs?: number;
  /** Whether to set the Durable Object alarm for the next due time. */
  scheduleAlarm?: boolean;
}

export interface DispatchReport {
  /** Requests whose send right this run claimed (each was sent at most once). */
  sent: string[];
  /** Requests moved to needs_check, expired or cancelled by this run. */
  changed: { requestId: string; status: RequestStatus; reason: string | null }[];
}

export interface RecordResult {
  stored: boolean;
  duplicate: boolean;
}

/**
 * SQLite-backed Durable Object that keeps relay events.
 *
 * Events are keyed by id so a repeated delivery of the same event is detected
 * as a duplicate instead of being stored twice.
 */
export class RelayStore extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        received_at TEXT NOT NULL
      )
    `);
    // Linear intake. One row per approved request once its comment
    // arrives; the comment ID is fixed as both the request comment and the
    // thread root and never changes afterwards.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS intake_requests (
        request_id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL,
        comment_id TEXT NOT NULL UNIQUE,
        root_id TEXT NOT NULL,
        status TEXT NOT NULL,
        first_delivery_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    // One-shot dispatch reservation per pending request. The send step
    // (dispatchDue) deletes it in the same transaction that claims the
    // send right, so a reservation is used at most once.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_reservations (
        request_id TEXT PRIMARY KEY,
        due_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    // One row per authenticated delivery attempt. Keyed by insertion order,
    // not by delivery ID, so a retry with the same delivery ID is recorded
    // again instead of being skipped. No comment bodies or secrets.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS intake_receipts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        request_id TEXT,
        comment_id TEXT
      )
    `);

    // Send step (AGE-28). Columns are added to intake_requests so the state
    // of a request lives in one row and changes with one conditional update.
    for (const [name, type] of [
      ["expires_at", "TEXT"],
      ["target", "TEXT"],
      ["comment_created_at", "TEXT"],
      ["send_attempt_id", "TEXT"],
      ["send_started_at", "TEXT"],
      ["acknowledged_at", "TEXT"],
      ["check_reason", "TEXT"],
      ["state_changed_at", "TEXT"],
      ["first_result_id", "TEXT"],
      ["result_seq", "INTEGER"],
      ["conflict_result_id", "TEXT"],
      ["conflict_at", "TEXT"],
    ] as const) {
      this.addColumnIfMissing("intake_requests", name, type);
    }
    // One row per claimed send right, and what came back. Never rewritten
    // into a second send.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_attempts (
        attempt_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        outcome TEXT,
        late INTEGER NOT NULL DEFAULT 0
      )
    `);
    // Every valid result comment seen for a request, so a second one is
    // noticed even if it arrives before the first is confirmed.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS result_candidates (
        request_id TEXT NOT NULL,
        result_comment_id TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY (request_id, result_comment_id)
      )
    `);
    // The result sequence. Starts at 0, only ever goes up by one, and only
    // together with storing a request's first valid result.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS result_signal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL CHECK (seq >= 0)
      )
    `);
    this.sql.exec(`INSERT INTO result_signal (id, seq) VALUES (1, 0) ON CONFLICT(id) DO NOTHING`);
    // Served signal reads per UTC minute (AGE-33), counted apart from AI runs
    // and Linear reads. Counts only: no client address, header or body.
    // Reads refused by the limiter are not written (they touch no table).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS signal_reads (
        minute TEXT PRIMARY KEY,
        served INTEGER NOT NULL CHECK (served >= 0)
      )
    `);
    // Field observation (AGE-31, field-observe mode). Metadata only, one row
    // per delivery that passed the refusal checks; see src/linear/observe.ts.
    // Never the whole comment body, a payload value, signature, or secret.
    // A differing in-scope request comment keeps up to 7 code points of the
    // expected and the received text around the first difference.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS field_observations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        linear_timestamp INTEGER,
        webhook_timestamp INTEGER NOT NULL,
        header_lag_ms INTEGER,
        body_lag_ms INTEGER NOT NULL,
        processing_ms INTEGER NOT NULL,
        body_bytes INTEGER NOT NULL,
        linear_event TEXT,
        top_keys TEXT NOT NULL,
        data_keys TEXT,
        created_at_match INTEGER,
        created_at_fraction_digits INTEGER,
        data_created_at_fraction_digits INTEGER,
        crlf_count INTEGER,
        compared_request_id TEXT,
        comment_match INTEGER,
        first_mismatch_at INTEGER,
        expected_around TEXT,
        actual_around TEXT,
        status INTEGER NOT NULL,
        outcome TEXT,
        reason TEXT
      )
    `);
    // Field observation (AGE-31 R2): signed, in-scope deliveries refused 401
    // stale_timestamp. IDs and times only, so a retry can be matched with
    // its first delivery.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS field_stale_deliveries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        linear_timestamp INTEGER,
        webhook_timestamp INTEGER NOT NULL,
        header_lag_ms INTEGER,
        body_lag_ms INTEGER NOT NULL,
        comment_id TEXT NOT NULL
      )
    `);
    // Local mock sender only: what would have been sent. No network.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mock_sends (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        ref TEXT NOT NULL
      )
    `);
  }

  private addColumnIfMissing(table: string, column: string, type: string): void {
    const has = this.sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info(?)`, table)
      .toArray()
      .some((c) => c.name === column);
    if (!has) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  private insertReceipt(r: IntakeReceiptRow): void {
    this.sql.exec(
      `INSERT INTO intake_receipts (delivery_id, received_at, outcome, reason, request_id, comment_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      r.deliveryId,
      r.receivedAt,
      r.outcome,
      r.reason,
      r.requestId,
      r.commentId,
    );
  }

  /**
   * Saves the pending request and its dispatch reservation in one
   * transaction, or reports why nothing new was created.
   *
   * - First matching comment: request and reservation saved -> accepted.
   * - Same comment again (any delivery ID): nothing new -> duplicate, except
   *   that a pending request missing its reservation gets only the
   *   reservation back -> reservation_restored.
   * - Another comment with the same request ID: not executed, the first
   *   comment stays -> conflicting_comment.
   */
  async claim(claim: IntakeClaim): Promise<{ outcome: ClaimOutcome }> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.sql
        .exec<{ comment_id: string; status: string }>(
          `SELECT comment_id, status FROM intake_requests WHERE request_id = ?`,
          claim.requestId,
        )
        .toArray()[0];

      let outcome: ClaimOutcome;
      if (!existing) {
        this.sql.exec(
          `INSERT INTO intake_requests
             (request_id, issue_id, comment_id, root_id, status, first_delivery_id, created_at,
              expires_at, target, comment_created_at, state_changed_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          claim.requestId,
          claim.issueId,
          claim.commentId,
          claim.commentId,
          claim.deliveryId,
          claim.receivedAt,
          claim.expiresAt,
          claim.target,
          claim.commentCreatedAt,
          claim.receivedAt,
        );
        this.insertReservation(claim);
        outcome = "accepted";
      } else if (existing.comment_id !== claim.commentId) {
        outcome = "conflicting_comment";
      } else if (existing.status === "pending" && !this.hasReservation(claim.requestId)) {
        this.insertReservation(claim);
        outcome = "reservation_restored";
      } else {
        outcome = "duplicate";
      }

      this.insertReceipt({
        deliveryId: claim.deliveryId,
        receivedAt: claim.receivedAt,
        outcome,
        reason: null,
        requestId: claim.requestId,
        commentId: claim.commentId,
      });
      return { outcome };
    });
    // Outside the transaction: (re)arm the alarm for the saved reservation.
    // Also done for duplicates, so a redelivery repairs a missing alarm.
    if (this.dispatchEnabled()) await this.scheduleNext(Date.now());
    return result;
  }

  async recordReceipt(receipt: IntakeReceipt): Promise<void> {
    this.insertReceipt(receipt);
  }

  /** Saves one field observation row (metadata only). */
  async recordObservation(o: DeliveryObservation): Promise<void> {
    const flag = (v: boolean | null) => (v === null ? null : v ? 1 : 0);
    this.sql.exec(
      `INSERT INTO field_observations
         (delivery_id, received_at, linear_timestamp, webhook_timestamp, header_lag_ms, body_lag_ms,
          processing_ms, body_bytes, linear_event, top_keys, data_keys, created_at_match,
          created_at_fraction_digits, data_created_at_fraction_digits, crlf_count,
          compared_request_id, comment_match, first_mismatch_at, expected_around, actual_around,
          status, outcome, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      o.deliveryId,
      o.receivedAt,
      o.linearTimestamp,
      o.webhookTimestamp,
      o.headerLagMs,
      o.bodyLagMs,
      o.processingMs,
      o.bodyBytes,
      o.linearEvent,
      JSON.stringify(o.topKeys),
      o.dataKeys === null ? null : JSON.stringify(o.dataKeys),
      flag(o.createdAtMatch),
      o.createdAtFractionDigits,
      o.dataCreatedAtFractionDigits,
      o.crlfCount,
      o.comparedRequestId,
      flag(o.commentMatch),
      o.firstMismatchAt,
      o.expectedAround,
      o.actualAround,
      o.status,
      o.outcome,
      o.reason,
    );
  }

  /** Saves one stale-timestamp record (IDs and times only). */
  async recordStaleDelivery(r: StaleDeliveryRecord): Promise<void> {
    this.sql.exec(
      `INSERT INTO field_stale_deliveries
         (delivery_id, received_at, linear_timestamp, webhook_timestamp, header_lag_ms, body_lag_ms, comment_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      r.deliveryId,
      r.receivedAt,
      r.linearTimestamp,
      r.webhookTimestamp,
      r.headerLagMs,
      r.bodyLagMs,
      r.commentId,
    );
  }

  /** Raw stale-timestamp rows, oldest first, for tests and inspection. */
  async staleDeliveryRows(): Promise<Record<string, SqlStorageValue>[]> {
    return this.sql.exec(`SELECT * FROM field_stale_deliveries ORDER BY seq`).toArray();
  }

  /** Raw field observation rows, oldest first, for tests and inspection. */
  async observationRows(): Promise<Record<string, SqlStorageValue>[]> {
    return this.sql.exec(`SELECT * FROM field_observations ORDER BY seq`).toArray();
  }

  /** Read-only view of the intake tables for tests and local inspection. */
  async intakeSnapshot(): Promise<IntakeSnapshot> {
    const requests = this.sql
      .exec<{
        request_id: string;
        issue_id: string;
        comment_id: string;
        root_id: string;
        status: string;
        first_delivery_id: string;
        created_at: string;
      }>(`SELECT * FROM intake_requests ORDER BY rowid`)
      .toArray()
      .map((r) => ({
        requestId: r.request_id,
        issueId: r.issue_id,
        commentId: r.comment_id,
        rootId: r.root_id,
        status: r.status,
        firstDeliveryId: r.first_delivery_id,
        createdAt: r.created_at,
      }));
    const reservations = this.sql
      .exec<{ request_id: string; due_at: string; created_at: string }>(
        `SELECT request_id, due_at, created_at FROM dispatch_reservations ORDER BY rowid`,
      )
      .toArray()
      .map((r) => ({ requestId: r.request_id, dueAt: r.due_at, createdAt: r.created_at }));
    const receipts = this.sql
      .exec<{
        delivery_id: string;
        received_at: string;
        outcome: string;
        reason: string | null;
        request_id: string | null;
        comment_id: string | null;
      }>(
        `SELECT delivery_id, received_at, outcome, reason, request_id, comment_id
         FROM intake_receipts ORDER BY seq`,
      )
      .toArray()
      .map((r) => ({
        deliveryId: r.delivery_id,
        receivedAt: r.received_at,
        outcome: r.outcome,
        reason: r.reason,
        requestId: r.request_id,
        commentId: r.comment_id,
      }));
    return { requests, reservations, receipts };
  }

  private hasReservation(requestId: string): boolean {
    return (
      this.sql
        .exec(`SELECT 1 FROM dispatch_reservations WHERE request_id = ?`, requestId)
        .toArray().length > 0
    );
  }

  private insertReservation(claim: IntakeClaim): void {
    this.sql.exec(
      `INSERT INTO dispatch_reservations (request_id, due_at, created_at) VALUES (?, ?, ?)`,
      claim.requestId,
      claim.receivedAt,
      claim.receivedAt,
    );
  }

  // ---------------------------------------------------------------------
  // Send step (AGE-28)
  //
  // Sending is driven only by saved reservations and the Durable Object
  // alarm, never by an intake event. A request is sent only by the run whose
  // conditional update moves it from `pending` to `sending`; that update and
  // the removal of the reservation commit before any network call starts.
  // See docs/dispatch.md for the state table.
  // ---------------------------------------------------------------------

  /** Attempt IDs whose send call is running in this instance right now. */
  private readonly inFlight = new Set<string>();

  /**
   * Fetch used by the field-grok sender. Tests replace it inside
   * runInDurableObject; production always uses the runtime's fetch, and only
   * through the single-URL transport in src/bots/http.ts.
   */
  grokFetch: typeof fetch = (input, init) => fetch(input, init);

  /**
   * Which sender, if any, this instance may use right now. Sending runs only
   * in local mock mode with the synthetic mock sender, in field-grok mode
   * with every switch on (src/bots/grok-field.ts), or as the no-network
   * stand-in in field-muse mode with every switch on (src/bots/muse-field.ts).
   * field-observe and every other mode never send.
   */
  private sendSetup(): { sender: DispatchSender; lookup: DispatchDeps["lookup"] } | null {
    if (this.env.RELAY_MODE === "local-mock") {
      if (this.env.RELAY_DISPATCH !== "mock") return null;
      return {
        sender: this.mockSender(),
        lookup: (id) => MOCK_INTAKE_CONFIG.requests.find((r) => r.requestId === id),
      };
    }
    if (this.env.RELAY_MODE === FIELD_MUSE_MODE) {
      // AGE-33 stand-in: never calls a bot (see src/bots/muse-field.ts).
      const muse = loadFieldMuseSetup(this.env);
      if (muse.ok) return { sender: this.mockSender(), lookup: muse.lookup };
      if (muse.state === "misconfigured") {
        console.warn(`field-muse stand-in is switched on but not configured: ${muse.problems.join("; ")}`);
      }
      return null;
    }
    const loaded = loadFieldGrokSetup(this.env, this.grokFetch);
    if (loaded.ok) return loaded.setup;
    if (loaded.state === "misconfigured") {
      // Names of the failed checks only, never a value.
      console.warn(`field-grok sending is switched on but not configured: ${loaded.problems.join("; ")}`);
    }
    return null;
  }

  private dispatchEnabled(): boolean {
    return this.sendSetup() !== null;
  }

  /**
   * Local mock sender. Each reference goes through the real per-bot routing
   * and the Grok adapter, with the synthetic connection, but the HTTP
   * request is handed to a recording transport instead of the network: it
   * is written to SQLite (key redacted) and answered with `answer` (200 by
   * default). It makes no network call.
   */
  mockSender(now: () => number = Date.now, answer: () => Response = () => new Response(null, { status: 200 })): DispatchSender {
    const sql = this.sql;
    return {
      send(ref: DispatchRef): Promise<SendOutcome> {
        const record: HttpTransport = async (url, init) => {
          const headers = new Headers(init.headers);
          sql.exec(
            `INSERT INTO mock_sends (request_id, attempt_id, sent_at, ref) VALUES (?, ?, ?, ?)`,
            ref.requestId,
            ref.attemptId,
            new Date(now()).toISOString(),
            JSON.stringify({
              url,
              method: init.method ?? "GET",
              contentType: headers.get("content-type"),
              // Never stored: only whether a Bearer key was attached.
              authorization: headers.get("authorization")?.startsWith("Bearer ") ? "Bearer [redacted]" : null,
              body: typeof init.body === "string" ? JSON.parse(init.body) : null,
            }),
          );
          return answer();
        };
        const adapters = { Grok: createGrokSender(MOCK_GROK_CONNECTION, record) };
        return routeByTarget(adapters).send(ref);
      },
    };
  }

  /** What the local mock sender would have put on the wire, for tests and inspection. */
  async mockSendRequests(): Promise<MockSendRequest[]> {
    return this.sql
      .exec<{ request_id: string; attempt_id: string; ref: string }>(
        `SELECT request_id, attempt_id, ref FROM mock_sends ORDER BY seq`,
      )
      .toArray()
      .map((r) => ({ requestId: r.request_id, attemptId: r.attempt_id, ...(JSON.parse(r.ref) as MockWire) }));
  }

  // ---------------------------------------------------------------------
  // Muse signal (AGE-29)
  // ---------------------------------------------------------------------

  /** Reads allowed by the signal limiter right now (in this instance). */
  private signalTokens = SIGNAL_BURST;
  private signalRefilledAt = 0;

  /**
   * The current result sequence, for GET /v1/muse/signal, behind a global
   * token bucket (SIGNAL_BURST reads, one more every SIGNAL_REFILL_MS). A
   * refused read touches no table. A served read changes nothing but its
   * per-minute count in `signal_reads` (AGE-33).
   */
  async readSignal(now: number = Date.now()): Promise<SignalRead> {
    if (this.signalRefilledAt === 0) this.signalRefilledAt = now;
    const refill = Math.floor(Math.max(0, now - this.signalRefilledAt) / SIGNAL_REFILL_MS);
    if (refill > 0) {
      this.signalTokens = Math.min(SIGNAL_BURST, this.signalTokens + refill);
      this.signalRefilledAt += refill * SIGNAL_REFILL_MS;
    }
    if (this.signalTokens < 1) {
      const retryAfterMs = this.signalRefilledAt + SIGNAL_REFILL_MS - now;
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    this.signalTokens--;
    const seq = this.sql.exec<{ seq: number }>(`SELECT seq FROM result_signal WHERE id = 1`).one().seq;
    this.sql.exec(
      `INSERT INTO signal_reads (minute, served) VALUES (?, 1)
       ON CONFLICT(minute) DO UPDATE SET served = served + 1`,
      new Date(now).toISOString().slice(0, 16),
    );
    return { ok: true, seq };
  }

  /** Served signal reads per UTC minute (`YYYY-MM-DDTHH:MM`), oldest first. */
  async signalReadCounts(): Promise<{ minute: string; served: number }[]> {
    return this.sql
      .exec<{ minute: string; served: number }>(`SELECT minute, served FROM signal_reads ORDER BY minute`)
      .toArray();
  }

  private defaultDeps(): DispatchDeps {
    const setup = this.sendSetup();
    return {
      sender: setup?.sender ?? null,
      lookup: setup?.lookup ?? (() => undefined),
      now: Date.now,
      scheduleAlarm: setup !== null,
    };
  }

  /** Consecutive alarm runs that threw, in this instance. */
  private alarmFailures = 0;

  async alarm(): Promise<void> {
    if (!this.dispatchEnabled()) return;
    try {
      await this.dispatchDue(this.defaultDeps());
      this.alarmFailures = 0;
    } catch {
      // Nothing is resent by a retry: a retry only sweeps and sends
      // requests that are still pending with a reservation. Re-arm with a
      // growing delay and stop after a few attempts instead of looping; the
      // next intake event or result re-arms the alarm as usual.
      this.alarmFailures++;
      if (this.alarmFailures <= MAX_ALARM_RETRIES) {
        const delay = ALARM_RETRY_BASE_MS * 2 ** (this.alarmFailures - 1);
        // If this setAlarm fails too, the error leaves alarm() uncaught.
        // The platform retries an alarm only when alarm() throws, so this
        // hands recovery to that retry instead of leaving no alarm at all.
        await this.ctx.storage.setAlarm(Date.now() + delay);
      }
    }
  }

  /**
   * One pass of the send step. Safe to run any number of times, including
   * concurrently: each due request is sent by at most one run.
   */
  async dispatchDue(deps: DispatchDeps): Promise<DispatchReport> {
    const report: DispatchReport = { sent: [], changed: [] };
    const now = deps.now();
    const nowIso = new Date(now).toISOString();

    // Transaction A: sweep stale states, re-check each due request, and
    // claim the send right. It commits before any send starts.
    const refs = this.ctx.storage.transactionSync(() => {
      this.sweep(now, nowIso, deps.lookup, report);
      if (!deps.sender) return [];
      const due = this.sql
        .exec<{
          request_id: string;
          issue_id: string;
          comment_id: string;
          root_id: string;
          expires_at: string | null;
          target: string | null;
        }>(
          `SELECT q.request_id, q.issue_id, q.comment_id, q.root_id, q.expires_at, q.target
           FROM dispatch_reservations r JOIN intake_requests q ON q.request_id = r.request_id
           WHERE r.due_at <= ? AND q.status = 'pending'
           ORDER BY r.rowid`,
          nowIso,
        )
        .toArray();
      const claimed: DispatchRef[] = [];
      for (const row of due) {
        // Re-check right before sending: still registered and active, not expired.
        const reg = deps.lookup(row.request_id);
        if (!reg || !reg.active) {
          this.moveFrom(row.request_id, ["pending"], "cancelled", "request_inactive", nowIso, report);
          continue;
        }
        // The registration must still name the issue the request was accepted
        // on. A scope moved to another issue in between is not sent. (The
        // target is read from the registration and routed by label, so a
        // label without its own adapter is refused: no_connection.)
        if (reg.issueId !== row.issue_id) {
          this.moveFrom(row.request_id, ["pending"], "cancelled", "request_scope_changed", nowIso, report);
          continue;
        }
        const expiry = Math.min(Date.parse(reg.expiresAt), parseOr(row.expires_at, Infinity));
        if (!(now < expiry)) {
          this.moveFrom(row.request_id, ["pending"], "expired", "request_expired", nowIso, report);
          continue;
        }
        const attemptId = crypto.randomUUID();
        const expiresAt = new Date(expiry).toISOString();
        // The send right: only the run whose update changes this row sends.
        // The effective expiry is saved with it, so the recovery alarm and
        // later sweeps use the same time as this re-check.
        const won = this.sql
          .exec(
            `UPDATE intake_requests
             SET status = 'sending', send_attempt_id = ?, send_started_at = ?, state_changed_at = ?,
                 expires_at = ?
             WHERE request_id = ? AND status = 'pending'
             RETURNING request_id`,
            attemptId,
            nowIso,
            nowIso,
            expiresAt,
            row.request_id,
          )
          .toArray();
        if (won.length !== 1) continue;
        // One-shot reservation: used up by the claim, so it is never sent twice.
        this.sql.exec(`DELETE FROM dispatch_reservations WHERE request_id = ?`, row.request_id);
        this.sql.exec(
          `INSERT INTO dispatch_attempts (attempt_id, request_id, started_at) VALUES (?, ?, ?)`,
          attemptId,
          row.request_id,
          nowIso,
        );
        claimed.push({
          v: 1,
          kind: "review_request",
          requestId: row.request_id,
          issueId: row.issue_id,
          commentId: row.comment_id,
          threadRootId: row.root_id,
          expiresAt,
          target: reg.target,
          attemptId,
        });
      }
      return claimed;
    });

    // Marked before the first await, so a concurrent sweep in this instance
    // can tell a live send from one cut off by a restart.
    for (const ref of refs) this.inFlight.add(ref.attemptId);
    if (refs.length > 0) {
      // Recovery alarm, armed before any send starts. scheduleNext counts
      // each live send at the end of its observation window or its expiry,
      // whichever is earlier, so if this instance dies mid-send that alarm
      // alone finds the cut-off send and marks it needs_check.
      try {
        await this.scheduleNext(now);
      } catch (err) {
        // Without that alarm no send may start. Drop only the marks this
        // run added: the rows stay `sending` with no live send, so the next
        // sweep moves them to needs_check and nothing is sent, now or later.
        for (const ref of refs) this.inFlight.delete(ref.attemptId);
        throw err;
      }
    }
    await Promise.all(refs.map((ref) => this.sendOnce(deps, ref)));
    report.sent = refs.map((r) => r.requestId);

    if (deps.scheduleAlarm) await this.scheduleNext(deps.now());
    return report;
  }

  /** Sends one claimed reference outside any transaction, then records the outcome. */
  private async sendOnce(deps: DispatchDeps, ref: DispatchRef): Promise<void> {
    try {
      let outcome: SendOutcome | { kind: "unknown"; reason: "send_failed" | "send_timeout" };
      try {
        outcome = await withTimeout(deps.sender!.send(ref), deps.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);
      } catch (err) {
        outcome = { kind: "unknown", reason: err instanceof SendTimeoutError ? "send_timeout" : "send_failed" };
      }
      this.finishSend(ref, outcome, deps.now());
      if (this.env.RELAY_MODE === FIELD_GROK_MODE || this.env.RELAY_MODE === FIELD_MUSE_MODE) {
        // One line per send for Workers Logs: references and the outcome
        // only, never the URL, the key or comment text. field-muse sends
        // nothing over the network (stand-in), so its line says so.
        console.log(
          JSON.stringify({
            event: this.env.RELAY_MODE === FIELD_MUSE_MODE ? "standin_send" : "grok_send",
            request_id: ref.requestId,
            attempt_id: ref.attemptId,
            outcome: outcome.kind,
            reason: "reason" in outcome ? outcome.reason : null,
          }),
        );
      }
    } finally {
      // If recording the outcome failed, the row stays `sending` with no
      // live send, and the next sweep moves it to needs_check.
      this.inFlight.delete(ref.attemptId);
    }
  }

  /**
   * Transaction B. Applies a send outcome only if the request is still in
   * the `sending` state of this very attempt; a late answer never
   * overwrites a result or a later state.
   */
  private finishSend(
    ref: DispatchRef,
    outcome: SendOutcome | { kind: "unknown"; reason: string },
    now: number,
  ): void {
    const nowIso = new Date(now).toISOString();
    this.ctx.storage.transactionSync(() => {
      let status: RequestStatus;
      let reason: string | null;
      let label: string;
      if (outcome.kind === "acknowledged") {
        status = "acknowledged";
        reason = null;
        label = "acknowledged";
      } else if (outcome.kind === "refused") {
        status = "held";
        reason = `refused:${outcome.reason}`.slice(0, 100);
        label = reason;
      } else {
        status = "needs_check";
        reason = outcome.reason.slice(0, 100);
        label = reason;
      }
      const applied = this.sql
        .exec(
          `UPDATE intake_requests
           SET status = ?, check_reason = ?, state_changed_at = ?,
               acknowledged_at = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_at END
           WHERE request_id = ? AND status = 'sending' AND send_attempt_id = ?
           RETURNING request_id`,
          status,
          reason,
          nowIso,
          status,
          nowIso,
          ref.requestId,
          ref.attemptId,
        )
        .toArray();
      this.sql.exec(
        `UPDATE dispatch_attempts SET finished_at = ?, outcome = ?, late = ? WHERE attempt_id = ? AND finished_at IS NULL`,
        nowIso,
        label,
        applied.length === 1 ? 0 : 1,
        ref.attemptId,
      );
    });
  }

  /** Moves stale states on. Runs inside transaction A. */
  private sweep(
    now: number,
    nowIso: string,
    lookup: DispatchDeps["lookup"],
    report: DispatchReport,
  ): void {
    this.restoreMissingReservations(now, nowIso, lookup, report);
    const rows = this.sql
      .exec<{
        request_id: string;
        status: RequestStatus;
        send_attempt_id: string | null;
        send_started_at: string | null;
        expires_at: string | null;
      }>(
        `SELECT request_id, status, send_attempt_id, send_started_at, expires_at
         FROM intake_requests WHERE status IN ('pending', 'sending', 'acknowledged', 'needs_check')`,
      )
      .toArray();
    for (const row of rows) {
      if (row.status === "sending" && !this.inFlight.has(row.send_attempt_id ?? "")) {
        // A send that is not running here was cut off (restart, or its
        // outcome could not be saved). Whether it arrived is unknown.
        this.moveFrom(row.request_id, ["sending"], "needs_check", "send_interrupted", nowIso, report);
        this.sql.exec(
          `UPDATE dispatch_attempts SET finished_at = ?, outcome = 'interrupted' WHERE attempt_id = ? AND finished_at IS NULL`,
          nowIso,
          row.send_attempt_id,
        );
        row.status = "needs_check";
      }
      if (row.status === "acknowledged" && now >= parseOr(row.send_started_at, Infinity) + OBSERVATION_WINDOW_MS) {
        this.moveFrom(row.request_id, ["acknowledged"], "needs_check", "no_result_in_window", nowIso, report);
        row.status = "needs_check";
      }
      if (row.status !== "sending" && now >= parseOr(row.expires_at, Infinity)) {
        this.moveFrom(row.request_id, ["pending", "acknowledged", "needs_check"], "expired", "request_expired", nowIso, report);
      }
    }
  }

  /**
   * A pending request that lost its reservation gets it back here, without
   * waiting for Linear to redeliver the comment, but only if it is still
   * registered, active and unexpired and no send was ever attempted for it.
   * Otherwise it is closed (cancelled or expired) or, if a send attempt
   * exists, moved to needs_check: it is never sent again.
   */
  private restoreMissingReservations(
    now: number,
    nowIso: string,
    lookup: DispatchDeps["lookup"],
    report: DispatchReport,
  ): void {
    const orphans = this.sql
      .exec<{ request_id: string; expires_at: string | null; send_attempt_id: string | null; attempts: number }>(
        `SELECT q.request_id, q.expires_at, q.send_attempt_id,
                (SELECT COUNT(*) FROM dispatch_attempts a WHERE a.request_id = q.request_id) AS attempts
         FROM intake_requests q
         WHERE q.status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM dispatch_reservations r WHERE r.request_id = q.request_id)`,
      )
      .toArray();
    for (const row of orphans) {
      if (row.attempts > 0 || row.send_attempt_id !== null) {
        this.moveFrom(row.request_id, ["pending"], "needs_check", "reservation_missing_after_attempt", nowIso, report);
        continue;
      }
      const reg = lookup(row.request_id);
      if (!reg || !reg.active) {
        this.moveFrom(row.request_id, ["pending"], "cancelled", "request_inactive", nowIso, report);
        continue;
      }
      if (!(now < Math.min(Date.parse(reg.expiresAt), parseOr(row.expires_at, Infinity)))) {
        this.moveFrom(row.request_id, ["pending"], "expired", "request_expired", nowIso, report);
        continue;
      }
      this.sql.exec(
        `INSERT INTO dispatch_reservations (request_id, due_at, created_at) VALUES (?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
        row.request_id,
        nowIso,
        nowIso,
      );
      report.changed.push({ requestId: row.request_id, status: "pending", reason: "reservation_restored" });
    }
  }

  /** Conditional state change. Keeps an earlier check reason if there is one. */
  private moveFrom(
    requestId: string,
    from: RequestStatus[],
    to: RequestStatus,
    reason: string,
    nowIso: string,
    report: DispatchReport,
  ): void {
    const moved = this.sql
      .exec(
        `UPDATE intake_requests
         SET status = ?, check_reason = COALESCE(check_reason, ?), state_changed_at = ?
         WHERE request_id = ? AND status IN (${from.map(() => "?").join(", ")})
         RETURNING request_id`,
        to,
        reason,
        nowIso,
        requestId,
        ...from,
      )
      .toArray();
    if (moved.length === 1) {
      this.sql.exec(`DELETE FROM dispatch_reservations WHERE request_id = ?`, requestId);
      report.changed.push({ requestId, status: to, reason });
    }
  }

  /**
   * Sets the single Durable Object alarm to the earliest time something
   * becomes due, or clears it. Event-driven: no fixed polling interval.
   */
  private async scheduleNext(now: number): Promise<void> {
    const times: number[] = [];
    const rows = this.sql
      .exec<{
        status: RequestStatus;
        send_attempt_id: string | null;
        send_started_at: string | null;
        expires_at: string | null;
        due_at: string | null;
      }>(
        `SELECT q.status, q.send_attempt_id, q.send_started_at, q.expires_at, r.due_at
         FROM intake_requests q LEFT JOIN dispatch_reservations r ON r.request_id = q.request_id
         WHERE q.status IN ('pending', 'sending', 'acknowledged', 'needs_check')`,
      )
      .toArray();
    for (const row of rows) {
      if (row.status === "sending") {
        if (!this.inFlight.has(row.send_attempt_id ?? "")) {
          // A cut-off send: due now, so the sweep marks it needs_check.
          times.push(now);
        } else {
          // A live send keeps its recovery time (end of window or expiry),
          // so another event re-arming the alarm cannot drop or postpone it.
          // Never earlier than one send timeout from now, so a send that is
          // still running cannot make the alarm fire in a tight loop.
          const deadline = Math.min(
            parseOr(row.send_started_at, now) + OBSERVATION_WINDOW_MS,
            parseOr(row.expires_at, Infinity),
          );
          times.push(Math.max(deadline, now + DEFAULT_SEND_TIMEOUT_MS));
        }
        continue;
      }
      // A pending request without a reservation is due now: the sweep
      // restores the reservation or closes the request.
      if (row.status === "pending") times.push(row.due_at ? parseOr(row.due_at, now) : now);
      if (row.status === "acknowledged") times.push(parseOr(row.send_started_at, now) + OBSERVATION_WINDOW_MS);
      const expiry = parseOr(row.expires_at, NaN);
      if (!Number.isNaN(expiry)) times.push(expiry);
    }
    if (times.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...times));
  }

  // ---------------------------------------------------------------------
  // Results and the result sequence (AGE-28)
  // ---------------------------------------------------------------------

  /**
   * Checks a result comment and, for the first valid one, stores its ID and
   * raises the sequence by one in the same transaction.
   *
   * - The same result comment again: duplicate, nothing changes.
   * - A different valid result after one was confirmed: both IDs are kept,
   *   the request is held as duplicate_result_held, the sequence stays.
   * - A second valid result seen before any was confirmed: no increment;
   *   both IDs are kept and the request is held.
   * - The sequence is never lowered.
   */
  async submitResult(sub: ResultSubmission): Promise<ResultOutcome> {
    const out = this.ctx.storage.transactionSync((): ResultOutcome => {
      const outcome = this.evaluateResult(sub);
      this.insertReceipt({
        deliveryId: sub.deliveryId,
        receivedAt: sub.receivedAt,
        outcome: outcome.outcome,
        reason: "reason" in outcome ? outcome.reason : null,
        requestId: sub.requestId,
        commentId: sub.resultCommentId,
      });
      return outcome;
    });
    if (this.dispatchEnabled()) await this.scheduleNext(Date.now());
    return out;
  }

  private evaluateResult(sub: ResultSubmission): ResultOutcome {
    const held = (reason: ResultHoldReason): ResultOutcome => ({ outcome: "held", reason });
    const q = this.sql
      .exec<{
        issue_id: string;
        comment_id: string;
        root_id: string;
        status: RequestStatus;
        comment_created_at: string | null;
        expires_at: string | null;
        first_result_id: string | null;
      }>(
        `SELECT issue_id, comment_id, root_id, status, comment_created_at, expires_at, first_result_id
         FROM intake_requests WHERE request_id = ?`,
        sub.requestId,
      )
      .toArray()[0];
    if (!q) return { outcome: "ignored", reason: "unknown_request" };

    const p = sub.parsed;
    if (!p) return held("result_malformed");
    if (
      sub.issueId !== q.issue_id ||
      sub.parentCommentId !== q.root_id ||
      p.headerRequestId !== sub.requestId ||
      p.requestId !== sub.requestId ||
      p.rootCommentId !== q.comment_id
    ) {
      return held("result_mismatch");
    }
    if (p.status !== RESULT_COMPLETE || p.content === "") return held("result_incomplete");

    // Written order, from Linear's timestamps; arrival order is not evidence.
    const written = parseOr(sub.createdAt, NaN);
    const original = parseOr(q.comment_created_at, NaN);
    if (Number.isNaN(written) || Number.isNaN(original) || written === original) {
      return held("result_order_unknown");
    }
    if (written < original) return held("result_order_invalid");

    // A valid result. The same confirmed comment again changes nothing.
    if (q.first_result_id === sub.resultCommentId) return { outcome: "duplicate" };
    const isNew =
      this.sql
        .exec(
          `INSERT INTO result_candidates (request_id, result_comment_id, first_seen_at) VALUES (?, ?, ?)
           ON CONFLICT DO NOTHING RETURNING result_comment_id`,
          sub.requestId,
          sub.resultCommentId,
          sub.receivedAt,
        )
        .toArray().length === 1;
    if (!isNew) return { outcome: "duplicate" };

    const others = this.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM result_candidates WHERE request_id = ? AND result_comment_id != ?`,
        sub.requestId,
        sub.resultCommentId,
      )
      .one().n;
    if (q.first_result_id !== null || others > 0) {
      // Two different valid results. Keep both IDs (the first stays as
      // first_result_id if one was confirmed), hold, never lower the sequence.
      // A request already closed or held (expired, cancelled, held) keeps
      // its state and reason; only the conflict evidence is added.
      this.sql.exec(
        `UPDATE intake_requests
         SET conflict_result_id = COALESCE(conflict_result_id, ?),
             conflict_at = COALESCE(conflict_at, ?),
             check_reason = CASE WHEN status IN ('expired', 'cancelled', 'held') THEN check_reason
                                 ELSE 'duplicate_result' END,
             state_changed_at = CASE WHEN status IN ('expired', 'cancelled', 'held', 'duplicate_result_held')
                                     THEN state_changed_at ELSE ? END,
             status = CASE WHEN status IN ('expired', 'cancelled', 'held') THEN status
                           ELSE 'duplicate_result_held' END
         WHERE request_id = ?`,
        sub.resultCommentId,
        sub.receivedAt,
        sub.receivedAt,
        sub.requestId,
      );
      this.sql.exec(`DELETE FROM dispatch_reservations WHERE request_id = ?`, sub.requestId);
      return held("duplicate_result");
    }

    if (q.status === "pending") {
      // A result for a request that was never sent: stop it from being sent.
      this.sql.exec(
        `UPDATE intake_requests SET status = 'held', check_reason = 'result_before_send', state_changed_at = ?
         WHERE request_id = ? AND status = 'pending'`,
        sub.receivedAt,
        sub.requestId,
      );
      this.sql.exec(`DELETE FROM dispatch_reservations WHERE request_id = ?`, sub.requestId);
      return held("result_before_send");
    }
    const open = q.status === "sending" || q.status === "acknowledged" || q.status === "needs_check";
    if (!open || !(parseOr(sub.receivedAt, Infinity) < parseOr(q.expires_at, Infinity))) {
      return held("result_after_close");
    }

    // The published sequence must stay a non-negative safe integer. Checked
    // only here, right before the one place that raises it, so every rule
    // above (same result, second result, result before send or after close)
    // applies unchanged at the limit. At the limit nothing is confirmed and
    // the candidate recorded above is removed again: no partial confirmation.
    const current = this.sql.exec<{ seq: number }>(`SELECT seq FROM result_signal WHERE id = 1`).one().seq;
    if (!(current < Number.MAX_SAFE_INTEGER)) {
      this.sql.exec(
        `DELETE FROM result_candidates WHERE request_id = ? AND result_comment_id = ?`,
        sub.requestId,
        sub.resultCommentId,
      );
      return held("sequence_limit");
    }

    // Confirm: store the first result ID and raise the sequence together.
    const seq = this.sql
      .exec<{ seq: number }>(`UPDATE result_signal SET seq = seq + 1 WHERE id = 1 RETURNING seq`)
      .one().seq;
    const confirmed = this.sql
      .exec(
        `UPDATE intake_requests
         SET status = 'result_confirmed', first_result_id = ?, result_seq = ?, state_changed_at = ?
         WHERE request_id = ? AND first_result_id IS NULL
           AND status IN ('sending', 'acknowledged', 'needs_check')
         RETURNING request_id`,
        sub.resultCommentId,
        seq,
        sub.receivedAt,
        sub.requestId,
      )
      .toArray();
    // Cannot happen inside this transaction; throwing rolls the increment back.
    if (confirmed.length !== 1) throw new Error("result confirmation lost its row");
    return { outcome: "result_confirmed", seq };
  }

  /** Read-only view of the send step, for tests and local inspection. */
  async dispatchSnapshot(): Promise<DispatchSnapshot> {
    const requests = this.sql
      .exec<Record<string, string | number | null>>(
        `SELECT request_id, status, expires_at, send_attempt_id, send_started_at, acknowledged_at,
                check_reason, state_changed_at, first_result_id, result_seq, conflict_result_id, conflict_at
         FROM intake_requests ORDER BY rowid`,
      )
      .toArray()
      .map((r) => ({
        requestId: r.request_id as string,
        status: r.status as RequestStatus,
        expiresAt: r.expires_at as string | null,
        sendAttemptId: r.send_attempt_id as string | null,
        sendStartedAt: r.send_started_at as string | null,
        acknowledgedAt: r.acknowledged_at as string | null,
        checkReason: r.check_reason as string | null,
        stateChangedAt: r.state_changed_at as string | null,
        firstResultId: r.first_result_id as string | null,
        resultSeq: r.result_seq as number | null,
        conflictResultId: r.conflict_result_id as string | null,
        conflictAt: r.conflict_at as string | null,
      }));
    const attempts = this.sql
      .exec<{ request_id: string; attempt_id: string; started_at: string; finished_at: string | null; outcome: string | null; late: number }>(
        `SELECT request_id, attempt_id, started_at, finished_at, outcome, late FROM dispatch_attempts ORDER BY rowid`,
      )
      .toArray()
      .map((r) => ({
        requestId: r.request_id,
        attemptId: r.attempt_id,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        outcome: r.outcome,
        late: r.late === 1,
      }));
    const results = this.sql
      .exec<{ request_id: string; result_comment_id: string; first_seen_at: string }>(
        `SELECT request_id, result_comment_id, first_seen_at FROM result_candidates ORDER BY rowid`,
      )
      .toArray()
      .map((r) => ({ requestId: r.request_id, resultCommentId: r.result_comment_id, firstSeenAt: r.first_seen_at }));
    const mockSends = this.sql
      .exec<{ request_id: string; attempt_id: string; sent_at: string }>(
        `SELECT request_id, attempt_id, sent_at FROM mock_sends ORDER BY seq`,
      )
      .toArray()
      .map((r) => ({ requestId: r.request_id, attemptId: r.attempt_id, sentAt: r.sent_at }));
    const seq = this.sql.exec<{ seq: number }>(`SELECT seq FROM result_signal WHERE id = 1`).one().seq;
    return { requests, attempts, results, mockSends, seq };
  }

  async record(event: MockEventInput): Promise<RecordResult> {
    const cursor = this.sql.exec(
      `INSERT INTO events (id, kind, payload, received_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      event.id,
      event.kind,
      event.payloadJson,
      new Date().toISOString(),
    );
    const stored = cursor.rowsWritten > 0;
    return { stored, duplicate: !stored };
  }

  async list(): Promise<StoredEvent[]> {
    return this.sql
      .exec<{ id: string; kind: string; payload: string; received_at: string }>(
        `SELECT id, kind, payload, received_at FROM events ORDER BY rowid`,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        payloadJson: row.payload,
        receivedAt: row.received_at,
      }));
  }

  async count(): Promise<number> {
    const row = this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM events`)
      .one();
    return row.n;
  }
}

/** Signal limiter: reads allowed at once, and one more read per interval. */
export const SIGNAL_BURST = 5;
export const SIGNAL_REFILL_MS = 12_000;

export type SignalRead = { ok: true; seq: number } | { ok: false; retryAfterSeconds: number };

interface MockWire {
  url: string;
  method: string;
  contentType: string | null;
  authorization: string | null;
  body: Record<string, string | number> | null;
}

export interface MockSendRequest extends MockWire {
  requestId: string;
  attemptId: string;
}

/** alarm() re-arms itself at most this many times in a row after throwing. */
const MAX_ALARM_RETRIES = 5;
const ALARM_RETRY_BASE_MS = 60_000;

class SendTimeoutError extends Error {}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function parseOr(iso: string | null, fallback: number): number {
  if (iso === null) return fallback;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? fallback : ms;
}
