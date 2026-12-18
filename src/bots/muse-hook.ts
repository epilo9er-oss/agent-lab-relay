import { isPublishableSeq, SIGNAL_VERSION } from "../muse-signal";

/**
 * Muse's lightweight hook: reference model (AGE-33).
 *
 * This file is NOT run by the relay. It is the executable description of
 * what Muse's hook must do, written as pure functions so the mock tests in
 * test/age33-muse-hook.test.ts can run it against the real relay code. Muse
 * builds and runs its own hook on its own platform; whether that platform
 * can run this logic as written is checked on Muse's side (see
 * docs/muse-hook.md).
 *
 * Every 60 s the hook reads `GET /v1/muse/signal` once and decides, with no
 * AI run and no Linear read:
 *
 * - no change            -> end quietly
 * - the sequence went up -> save `seen` and a new attempt, then wake Muse once
 * - 429 or 503           -> keep the last good values, follow Retry-After
 * - anything unexpected  -> keep the last good values and end quietly
 * - the sequence went down, or state does not fit -> stop waking (halted)
 *
 * The signal is only a reason to look. It never approves anything: the woken
 * Muse run (./muse-run.ts) decides from its own ledger and its
 * authenticated Linear connection.
 *
 * State is split by writer so the hook and the Muse run never overwrite each
 * other's fields:
 *
 * - HookState (this file) is written by the hook only.
 * - The ledger (./muse-run.ts) is written by the Muse run only; the hook
 *   reads `processed`, the last finished attempt and the open entries.
 */

export const HOOK_POLL_INTERVAL_MS = 60_000;
/** Longest Retry-After the hook honours; a longer one is cut to this. */
export const MAX_RETRY_AFTER_MS = 60 * 60_000;

/** One wake. Started by the hook; finished by the Muse run (in the ledger). */
export interface HookAttempt {
  /** Sequence the wake is for (`seen` at the time). */
  seq: number;
  /** Attempt number for this sequence. AGE-33 makes only attempt 1 (retries are AGE-34). */
  n: number;
  startedAt: number;
}

export interface HookState {
  v: 1;
  /** Last good sequence read from the signal; null before the first good read. */
  seen: number | null;
  /** Sequence taken as already handled when the hook started (first good read). */
  baseline: number | null;
  /** Latest wake. Kept after it finishes, so the same sequence is never woken twice here. */
  attempt: HookAttempt | null;
  /** No request before this time (from Retry-After). */
  retryAt: number | null;
  lastGoodAt: number | null;
  /** Set when the hook stops waking and needs a person. Never cleared by the hook. */
  halted: string | null;
}

export const INITIAL_HOOK_STATE: HookState = Object.freeze({
  v: 1,
  seen: null,
  baseline: null,
  attempt: null,
  retryAt: null,
  lastGoodAt: null,
  halted: null,
}) as HookState;

/** What the hook reads from the ledger. It never writes it. */
export interface LedgerView {
  /** Sequence the Muse run finished handling; null until the first finished run. */
  processed: number | null;
  /** The last attempt the Muse run finished (any outcome). */
  finished: { seq: number; n: number } | null;
  /** Entries still waiting for a result, a reply or a report. */
  openEntries: number;
}

export type SignalReading =
  | { kind: "ok"; seq: number }
  | { kind: "retry"; status: 429 | 503; retryAfterMs: number | null }
  | { kind: "failed"; reason: string };

/**
 * Reads one signal answer. A 200 body must be exactly `{"v":1,"seq":<n>}`:
 * any other field (for example `pending`), another version or a bad number
 * is a failed read, and the last good value stays.
 */
export function readSignalAnswer(status: number, retryAfter: string | null, bodyText: string, now: number): SignalReading {
  if (status === 429 || status === 503) return { kind: "retry", status, retryAfterMs: parseRetryAfter(retryAfter, now) };
  if (status !== 200) return { kind: "failed", reason: `http_${status}` };
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { kind: "failed", reason: "malformed" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { kind: "failed", reason: "malformed" };
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "seq" || keys[1] !== "v") return { kind: "failed", reason: "malformed" };
  const { v, seq } = body as { v: unknown; seq: unknown };
  if (v !== SIGNAL_VERSION || !isPublishableSeq(seq)) return { kind: "failed", reason: "malformed" };
  return { kind: "ok", seq };
}

/** Retry-After as delay-seconds or an HTTP date, in ms from now; null if absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const text = value.trim();
  let ms: number;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}

/** Whether the hook makes its one HTTP request in this tick. */
export function shouldPoll(state: HookState, now: number): boolean {
  if (state.halted !== null) return false;
  return state.retryAt === null || now >= state.retryAt;
}

export type HookDecision =
  | { action: "quiet"; reason: "baseline" | "no_change" | "in_flight" | "already_attempted" | "retry_later" | "read_failed" | "halted" }
  | { action: "wake"; seq: number; attempt: number }
  | { action: "halt"; reason: "sequence_decreased" | "baseline_with_open_entries" | "state_invalid" };

/**
 * One hook step after a read. Returns the new hook state (save it BEFORE
 * waking Muse) and what to do. Never reads Linear, never runs AI.
 */
export function hookStep(state: HookState, reading: SignalReading, ledger: LedgerView, now: number): { state: HookState; decision: HookDecision } {
  // F4: a halted hook stays halted, with its state untouched, even if a read
  // reaches this step without shouldPoll.
  if (state.halted !== null) return { state, decision: { action: "quiet", reason: "halted" } };
  if (reading.kind === "retry") {
    const retryAt = reading.retryAfterMs === null ? null : now + reading.retryAfterMs;
    return { state: { ...state, retryAt }, decision: { action: "quiet", reason: "retry_later" } };
  }
  if (reading.kind === "failed") return { state, decision: { action: "quiet", reason: "read_failed" } };

  const seq = reading.seq;
  const good = { ...state, retryAt: null, lastGoodAt: now };
  const halt = (reason: "sequence_decreased" | "baseline_with_open_entries" | "state_invalid") => ({
    state: { ...good, halted: reason },
    decision: { action: "halt", reason } as HookDecision,
  });

  if (state.seen === null) {
    // First good read. Take it as the baseline only when nothing is open and
    // nothing was ever processed; otherwise a person checks first, so an
    // open request is never skipped or overwritten.
    if (state.baseline !== null || state.attempt !== null || ledger.processed !== null || ledger.finished !== null) {
      return halt("state_invalid");
    }
    if (ledger.openEntries > 0) return halt("baseline_with_open_entries");
    return { state: { ...good, seen: seq, baseline: seq }, decision: { action: "quiet", reason: "baseline" } };
  }
  if (seq < state.seen) return halt("sequence_decreased");

  const seen = seq;
  const processed = ledger.processed ?? state.baseline;
  if (processed === null || processed > seen) return halt("state_invalid");
  const next = { ...good, seen };
  if (seen === processed) return { state: next, decision: { action: "quiet", reason: "no_change" } };

  const attempt = state.attempt;
  if (attempt !== null) {
    const done = ledger.finished !== null && ledger.finished.seq === attempt.seq && ledger.finished.n === attempt.n;
    if (!done) return { state: next, decision: { action: "quiet", reason: "in_flight" } };
    // This sequence was already tried once. A second try is AGE-34's job.
    if (attempt.seq >= seen) return { state: next, decision: { action: "quiet", reason: "already_attempted" } };
  }
  const started: HookAttempt = { seq: seen, n: 1, startedAt: now };
  return { state: { ...next, attempt: started }, decision: { action: "wake", seq: seen, attempt: 1 } };
}
