import { DurableObject } from "cloudflare:workers";
import type { ClaimOutcome, IntakeClaim, IntakeReceipt } from "./linear/intake";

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
    // One-shot dispatch reservation per pending request. Dispatch itself is
    // not implemented yet; nothing reads this table to send anything.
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
    return this.ctx.storage.transactionSync(() => {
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
             (request_id, issue_id, comment_id, root_id, status, first_delivery_id, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
          claim.requestId,
          claim.issueId,
          claim.commentId,
          claim.commentId,
          claim.deliveryId,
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
  }

  async recordReceipt(receipt: IntakeReceipt): Promise<void> {
    this.insertReceipt(receipt);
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
