import { DurableObject } from "cloudflare:workers";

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
