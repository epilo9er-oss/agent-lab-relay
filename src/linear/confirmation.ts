/**
 * PM confirmation replies.
 *
 * After checking a review result, the PM (Muse in C-1) leaves one reply in
 * the same thread. Its first line uses the work type `PM 확인`, never the
 * result work type `검토 결과`:
 *
 *   [Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001]
 *
 * The relay recognises such a reply only to record it and move on. It is
 * never a result: it does not confirm a request, raise the result
 * sequence, or count as a second result. The two first lines cannot both
 * match, because the third field must be exactly one of the two work types
 * (see the tests in test/muse-signal.test.ts).
 *
 * As with results, the name and role prove nothing on a shared account.
 */

export const CONFIRMATION_WORK_TYPE = "PM 확인";

const HEADER = /^\[[^[\]|\n]+ \| [^[\]|\n]+ \| PM 확인 · 요청 (R-\d{4}-\d{4})\]$/;

/** True when the first line is a PM confirmation header. */
export function looksLikeConfirmation(body: string): boolean {
  const firstLine = body.replace(/\r\n/g, "\n").split("\n", 1)[0] ?? "";
  return HEADER.test(firstLine);
}

/** Request ID named in a confirmation header, or null. */
export function confirmationRequestId(body: string): string | null {
  const firstLine = body.replace(/\r\n/g, "\n").split("\n", 1)[0] ?? "";
  return HEADER.exec(firstLine)?.[1] ?? null;
}

export interface ParsedConfirmation {
  /** Request ID in the first line. */
  headerRequestId: string;
  /** Request ID on the `요청 ID:` line. */
  requestId: string;
  /** Result comment ID on the `결과 댓글 ID:` line. */
  resultCommentId: string;
}

/**
 * Parses a confirmation reply in the layout Muse writes (AGE-33):
 *
 *   [Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001]
 *   요청 ID: R-0000-0001
 *   결과 댓글 ID: <result comment ID>
 *   ...
 *
 * Returns null when the header or either ID line is missing or empty. The
 * relay itself only needs looksLikeConfirmation; this is for Muse's own
 * check before reusing an existing reply.
 */
export function parseConfirmationComment(body: string): ParsedConfirmation | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  if (!header) return null;
  const field = (line: string | undefined, prefix: string) =>
    line !== undefined && line.startsWith(prefix) ? line.slice(prefix.length).trim() : "";
  const requestId = field(lines[1], "요청 ID: ");
  const resultCommentId = field(lines[2], "결과 댓글 ID: ");
  if (requestId === "" || resultCommentId === "") return null;
  return { headerRequestId: header[1]!, requestId, resultCommentId };
}
