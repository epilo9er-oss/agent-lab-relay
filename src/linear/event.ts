/**
 * Internal event format.
 *
 * After a delivery passes the size limit, signature, envelope, timestamp,
 * and scope checks, the intake turns it into one `RelayCommentEvent`. Later
 * stages (storage now, dispatch later) read this shape instead of Linear's
 * raw payload.
 *
 * The event describes only what happened in Linear and when the relay saw
 * it. It carries no reviewer address, call format, model name, or
 * credential of any bot: which bot is asked, and how, is looked up from the
 * registered request by later stages. Adding another bot therefore does not
 * change this type.
 *
 * Required fields are always set; a delivery that lacks one is answered
 * 400/401 or saved only as a held receipt, and never becomes an event.
 * Optional fields are null when the payload omits them or sends null. The
 * full table of sources and missing/null handling is in
 * docs/linear-intake.md ("Internal event format").
 *
 * Creating an event is not sending it. The event is built before the
 * claim result is known, so a duplicate or conflicting delivery also
 * produces one. Whether anything is sent is decided later by the send step,
 * from the saved dispatch reservation and that step's own send permission,
 * never from the existence of an event.
 *
 * Two kinds of comment reach this type: the registered request comment
 * (top-level, `parentCommentId` null) and a reply whose first line is a
 * review result header (`parentCommentId` set; see ./result.ts). Every
 * other reply is ignored before it.
 */
export interface RelayCommentEvent {
  source: "linear";
  /** `Linear-Delivery` header, 1 to 200 characters. Tracking only, never the dedupe key. */
  deliveryId: string;
  /** Webhook (source) that sent the delivery; equals the registered one. */
  webhookId: string;
  /** Linear workspace; equals the registered one. */
  organizationId: string;
  kind: "comment.create";
  issueId: string;
  commentId: string;
  /** Optional. null for a request comment (payload field missing or null); the parent for a result reply. */
  parentCommentId: string | null;
  /** Comment text exactly as delivered (CRLF not yet normalised). */
  body: string;
  /** When Linear sent the delivery, in ms since the epoch. */
  webhookTimestamp: number;
  /**
   * When the action happened in Linear, from the payload's top-level
   * `createdAt`, if present. Used to check written order: it is saved with
   * the request comment, and a result counts only if its own value is later.
   * A missing value on either side, or equal values, hold the result
   * (`result_order_unknown`); an earlier value is `result_order_invalid`.
   * Whether this equals the comment's own `data.createdAt`, and its
   * precision, are to be measured with real payloads (AGE-31).
   */
  eventCreatedAt: string | null;
  /** When the relay accepted the delivery, by its own clock. */
  receivedAt: string;
}

/** Normalises an optional timestamp: a parseable string becomes ISO 8601, anything else null. */
export function optionalIsoTime(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}
