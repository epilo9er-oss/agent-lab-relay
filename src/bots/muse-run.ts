import { confirmationRequestId, looksLikeConfirmation } from "../linear/confirmation";
import { parseResultComment, RESULT_COMPLETE } from "../linear/result";
import type { HookState, LedgerView } from "./muse-hook";

/**
 * The woken Muse run: reference model (AGE-33).
 *
 * Like ./muse-hook.ts this is NOT run by the relay. It describes, as code
 * the mock tests can run, what Muse does after one wake:
 *
 * 1. Check the wake against the hook's attempt. A stale wake does nothing.
 * 2. For each open ledger entry (made when the user asked, in the first
 *    conversation), read the request thread through the authenticated
 *    Linear connection. Nothing in the signal or in a comment widens what
 *    the entry approved.
 * 3. Exactly one valid result -> find an existing `PM 확인` reply for the
 *    request in the thread; only if there is none, write one. Save the reply
 *    ID and `report_pending` (checkpoint 1).
 *    No result -> leave the entry open. Two or more -> stop the entry, no
 *    reply and no report.
 * 4. Raise `processed` to the woken sequence and finish the attempt
 *    (checkpoint 2). `processed` means "Linear handling done", nothing more.
 * 5. Report each entry from step 3 once to its first conversation, then save
 *    the report evidence separately (checkpoint 3). A failed report stays
 *    `report_pending` for a person to resume (first test: manual).
 *
 * A Linear failure (including 429/503) ends the run with nothing written
 * and `processed` unchanged; Retry-After is kept for the next run.
 */

export type EntryStatus = "awaiting_result" | "report_pending" | "reported" | "stopped";

export interface LedgerEntry {
  requestId: string;
  /** Linear issue UUID the user approved. */
  issueId: string;
  /** The request comment (thread root) Muse posted; the run looks only under it. */
  rootCommentId: string;
  /** Reference to the conversation the user first asked in. Reports go only there. */
  conversationRef: string;
  expiresAt: string;
  status: EntryStatus;
  resultCommentId: string | null;
  /** ID of Muse's `PM 확인` reply, saved before `processed` moves. */
  confirmReplyId: string | null;
  /** Evidence of the report to the first conversation, saved separately. */
  report: { at: number; messageRef: string | null } | null;
  /** Why the entry was stopped, or why its report is still pending. */
  note: string | null;
}

export interface MuseLedger {
  v: 1;
  processed: number | null;
  /** Last finished attempt (any outcome); the hook reads it. */
  finished: { seq: number; n: number; outcome: string; at: number } | null;
  /** Linear asked us to wait (Retry-After) until this time. */
  linearRetryAt: number | null;
  entries: LedgerEntry[];
}

export const EMPTY_LEDGER: MuseLedger = Object.freeze({
  v: 1,
  processed: null,
  finished: null,
  linearRetryAt: null,
  entries: [],
}) as MuseLedger;

export function ledgerView(ledger: MuseLedger): LedgerView {
  return {
    processed: ledger.processed,
    finished: ledger.finished && { seq: ledger.finished.seq, n: ledger.finished.n },
    openEntries: ledger.entries.filter((e) => e.status === "awaiting_result" || e.status === "report_pending").length,
  };
}

export interface ThreadReply {
  id: string;
  parentId: string | null;
  body: string;
  createdAt: number;
}

/** Linear refused or failed; `retryAfterMs` from a 429/503 answer when given. */
export class LinearUnavailableError extends Error {
  constructor(
    readonly status: number | null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`linear_unavailable${status === null ? "" : `_${status}`}`);
  }
}

export interface MuseRunDeps {
  loadHook(): Promise<HookState>;
  loadLedger(): Promise<MuseLedger>;
  /** Each call is one checkpoint. Must be durable before it returns. */
  saveLedger(ledger: MuseLedger): Promise<void>;
  linear: {
    /** Replies under `rootCommentId` in the issue, through Muse's authenticated connection. */
    listReplies(issueId: string, rootCommentId: string): Promise<ThreadReply[]>;
    /** Writes one reply; returns its ID. */
    postReply(issueId: string, parentId: string, body: string): Promise<{ id: string }>;
  };
  /** Posts into the first conversation; returns a message reference when the platform gives one. */
  report(conversationRef: string, text: string): Promise<{ messageRef: string | null }>;
  now(): number;
}

export type MuseRunOutcome =
  | { outcome: "stale_wake" }
  | { outcome: "linear_wait" }
  | { outcome: "linear_unavailable"; status: number | null }
  | { outcome: "processed"; replied: string[]; reported: string[]; reportFailed: string[]; stopped: string[] };

export function confirmationReplyBody(entry: LedgerEntry, resultCommentId: string): string {
  return [
    `[Muse | 공동 COO · PM | PM 확인 · 요청 ${entry.requestId}]`,
    `요청 ID: ${entry.requestId}`,
    `결과 댓글 ID: ${resultCommentId}`,
    "확인: 결과 한 건을 확인했고 처음 요청한 대화로 보고합니다.",
  ].join("\n");
}

export function reportText(entry: LedgerEntry, resultContent: string): string {
  return [`요청 ${entry.requestId}의 검토 결과가 도착했습니다.`, resultContent].join("\n");
}

/** Valid results for the entry: right thread, right request, complete, written after the request. */
function validResults(entry: LedgerEntry, replies: ThreadReply[], rootCreatedAt: number | null) {
  const out = new Map<string, string>();
  for (const r of replies) {
    if (r.parentId !== entry.rootCommentId) continue;
    const parsed = parseResultComment(r.body);
    if (!parsed) continue;
    if (parsed.headerRequestId !== entry.requestId || parsed.requestId !== entry.requestId) continue;
    if (parsed.rootCommentId !== entry.rootCommentId || parsed.status !== RESULT_COMPLETE || parsed.content === "") continue;
    if (rootCreatedAt !== null && !(r.createdAt > rootCreatedAt)) continue;
    out.set(r.id, parsed.content);
  }
  return out;
}

function confirmationsFor(entry: LedgerEntry, replies: ThreadReply[]): string[] {
  return replies
    .filter((r) => r.parentId === entry.rootCommentId && looksLikeConfirmation(r.body) && confirmationRequestId(r.body) === entry.requestId)
    .map((r) => r.id);
}

/**
 * One Muse run for the wake of `wakeSeq`. `rootCreatedAt` lets the caller
 * pass the request comment's time when known (null skips the order check,
 * which the relay already applied to the same result).
 */
export async function runMuse(wakeSeq: number, deps: MuseRunDeps, rootCreatedAt: (requestId: string) => number | null = () => null): Promise<MuseRunOutcome> {
  const hook = await deps.loadHook();
  let ledger = await deps.loadLedger();
  const attempt = hook.attempt;
  const alreadyFinished = attempt !== null && ledger.finished !== null && ledger.finished.seq === attempt.seq && ledger.finished.n === attempt.n;
  if (attempt === null || attempt.seq !== wakeSeq || alreadyFinished) return { outcome: "stale_wake" };

  const now = deps.now();
  if (ledger.linearRetryAt !== null && now < ledger.linearRetryAt) {
    // Linear asked us to wait. Finish the attempt without reading; the next
    // sequence change wakes us again. processed stays.
    ledger = { ...ledger, finished: { seq: attempt.seq, n: attempt.n, outcome: "linear_wait", at: now } };
    await deps.saveLedger(ledger);
    return { outcome: "linear_wait" };
  }

  const replied: string[] = [];
  const stopped: string[] = [];
  const toReport = new Map<string, string>();
  const update = (requestId: string, patch: Partial<LedgerEntry>) => {
    ledger = { ...ledger, entries: ledger.entries.map((e) => (e.requestId === requestId ? { ...e, ...patch } : e)) };
  };

  for (const entry of ledger.entries) {
    if (entry.status !== "awaiting_result") continue;
    if (now >= Date.parse(entry.expiresAt)) {
      update(entry.requestId, { status: "stopped", note: "expired" });
      await deps.saveLedger(ledger);
      stopped.push(entry.requestId);
      continue;
    }
    try {
      const replies = await deps.linear.listReplies(entry.issueId, entry.rootCommentId);
      const results = validResults(entry, replies, rootCreatedAt(entry.requestId));
      if (results.size === 0) continue; // not yet: wait for the next sequence
      if (results.size > 1) {
        // Two different valid results: no reply, no report; a person decides.
        update(entry.requestId, { status: "stopped", note: "duplicate_results" });
        await deps.saveLedger(ledger);
        stopped.push(entry.requestId);
        continue;
      }
      const [resultId, content] = [...results][0]!;
      let confirmId = confirmationsFor(entry, replies)[0] ?? null;
      if (confirmId === null) {
        try {
          confirmId = (await deps.linear.postReply(entry.issueId, entry.rootCommentId, confirmationReplyBody(entry, resultId))).id;
        } catch (err) {
          // The answer may be lost after the write. Look before anything else.
          const again = confirmationsFor(entry, await deps.linear.listReplies(entry.issueId, entry.rootCommentId));
          if (again.length === 0) throw err;
          confirmId = again[0]!;
        }
        replied.push(entry.requestId);
      }
      // Checkpoint 1: reply ID and report_pending, before processed moves.
      update(entry.requestId, { status: "report_pending", resultCommentId: resultId, confirmReplyId: confirmId });
      await deps.saveLedger(ledger);
      toReport.set(entry.requestId, content);
    } catch (err) {
      if (!(err instanceof LinearUnavailableError)) throw err;
      const retryAt = err.retryAfterMs === null ? null : now + err.retryAfterMs;
      ledger = {
        ...ledger,
        linearRetryAt: retryAt,
        finished: { seq: attempt.seq, n: attempt.n, outcome: err.message, at: deps.now() },
      };
      await deps.saveLedger(ledger);
      return { outcome: "linear_unavailable", status: err.status };
    }
  }

  // Checkpoint 2: Linear handling for this sequence is done.
  ledger = {
    ...ledger,
    processed: Math.max(ledger.processed ?? attempt.seq, attempt.seq),
    linearRetryAt: null,
    finished: { seq: attempt.seq, n: attempt.n, outcome: "processed", at: deps.now() },
  };
  await deps.saveLedger(ledger);

  // Checkpoint 3: one report per entry from this run, evidence saved apart.
  const reported: string[] = [];
  const reportFailed: string[] = [];
  for (const [requestId, content] of toReport) {
    const entry = ledger.entries.find((e) => e.requestId === requestId)!;
    try {
      const sent = await deps.report(entry.conversationRef, reportText(entry, content));
      update(requestId, { status: "reported", report: { at: deps.now(), messageRef: sent.messageRef } });
      reported.push(requestId);
    } catch {
      // Unknown whether it arrived: never resend automatically. A person
      // checks the first conversation and resumes (first test: manual).
      update(requestId, { note: "report_failed" });
      reportFailed.push(requestId);
    }
    await deps.saveLedger(ledger);
  }
  return { outcome: "processed", replied, reported, reportFailed, stopped };
}
