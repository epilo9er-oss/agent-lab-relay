/**
 * Send step: common types shared by the store and any sender.
 *
 * The store decides *whether* a request may be sent, from its saved
 * reservation and an atomic claim of the send right. A sender decides only
 * *how* one reference reaches its target. Nothing in this file names a bot,
 * an address, a credential, or a call format: a sender for a particular bot
 * (a later issue) implements `DispatchSender` on its own.
 */

/** References a sender may pass on. No comment text and no secrets. */
export interface DispatchRef {
  v: 1;
  kind: "review_request";
  requestId: string;
  issueId: string;
  commentId: string;
  threadRootId: string;
  /** ISO 8601 expiry of the registered request. */
  expiresAt: string;
  /** Registered target label, e.g. the reviewer's name. Not an address. */
  target: string;
  /** Unique per claimed send right; lets the receiver de-duplicate. */
  attemptId: string;
}

/**
 * What the sender learned from its target.
 *
 * - `acknowledged`: the target accepted the request (for HTTP, a 200). This
 *   is not a result, and not proof that work started.
 * - `refused`: the target answered and clearly did not accept it (refusal,
 *   rate limit, explicit failure). The request is held for an operator.
 * - `unknown`: the target answered, but the answer does not say whether the
 *   request was accepted (for HTTP, an unexpected status). Handled like a
 *   lost response: `needs_check`, never sent again on its own.
 *
 * A thrown error or a timeout means the outcome is unknown (the request may
 * or may not have arrived); the store then marks the request `needs_check`
 * and never sends it again on its own.
 */
export type SendOutcome =
  | { kind: "acknowledged" }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; reason: string };

export interface DispatchSender {
  send(ref: DispatchRef): Promise<SendOutcome>;
}

/**
 * Request states. Only the transitions listed in docs/dispatch.md happen,
 * and only through conditional updates in src/relay-store.ts.
 */
export type RequestStatus =
  | "pending"
  | "sending"
  | "acknowledged"
  | "needs_check"
  | "held"
  | "result_confirmed"
  | "duplicate_result_held"
  | "expired"
  | "cancelled";

/** A sent request with no valid result after this long needs a person. */
export const OBSERVATION_WINDOW_MS = 10 * 60_000;
/** A send call that has not answered by then is treated as a lost response. */
export const DEFAULT_SEND_TIMEOUT_MS = 10_000;
