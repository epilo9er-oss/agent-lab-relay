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
