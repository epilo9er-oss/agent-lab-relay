/**
 * Review result comments.
 *
 * A reviewer answers a request with one reply under the request comment, in
 * this form (design v0.1.0, section 3):
 *
 *   [<name> | <role> | 검토 결과 · 요청 R-0000-0001]
 *   요청 ID: R-0000-0001
 *   원댓글 ID: <request comment ID>
 *   상태: 완료
 *   검토 결과: <non-empty text, may continue on later lines>
 *
 * The name and role in the first line are not checked: on a shared account
 * they prove nothing about who wrote the comment. What is checked is that
 * the reply sits in the right thread and refers to the right request.
 */

export const RESULT_COMPLETE = "완료";

const HEADER = /^\[[^[\]|\n]+ \| [^[\]|\n]+ \| 검토 결과 · 요청 (R-\d{4}-\d{4})\]$/;
const FIELDS = [
  ["requestId", "요청 ID: "],
  ["rootCommentId", "원댓글 ID: "],
  ["status", "상태: "],
] as const;
const CONTENT_PREFIX = "검토 결과: ";

export interface ParsedResult {
  /** Request ID in the first line. */
  headerRequestId: string;
  /** Request ID on the `요청 ID:` line. */
  requestId: string;
  /** Request comment ID on the `원댓글 ID:` line. */
  rootCommentId: string;
  status: string;
  /** Review text, trimmed. May be empty; the store rejects that. */
  content: string;
}

/** True when the first line is a result header; such a reply is handled as a result. */
export function looksLikeResult(body: string): boolean {
  const firstLine = body.replace(/\r\n/g, "\n").split("\n", 1)[0] ?? "";
  return HEADER.test(firstLine);
}

/** Returns the parsed fields, or null if the layout does not match. */
export function parseResultComment(body: string): ParsedResult | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  if (!header) return null;
  const values: Record<string, string> = {};
  for (let i = 0; i < FIELDS.length; i++) {
    const [key, prefix] = FIELDS[i]!;
    const line = lines[i + 1];
    if (line === undefined || !line.startsWith(prefix)) return null;
    values[key] = line.slice(prefix.length).trim();
  }
  const contentLine = lines[FIELDS.length + 1];
  if (contentLine === undefined || !contentLine.startsWith(CONTENT_PREFIX.trimEnd())) return null;
  const content = [contentLine.slice(CONTENT_PREFIX.trimEnd().length), ...lines.slice(FIELDS.length + 2)]
    .join("\n")
    .trim();
  return {
    headerRequestId: header[1]!,
    requestId: values.requestId!,
    rootCommentId: values.rootCommentId!,
    status: values.status!,
    content,
  };
}
