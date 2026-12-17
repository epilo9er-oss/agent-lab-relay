/**
 * Bounded read of a webhook request body.
 *
 * The limit is enforced on the bytes actually read from the stream, so a
 * missing, malformed, or understated `Content-Length` header cannot raise
 * it. A declared length above the limit is refused before anything is read.
 * Reading stops, and the stream is cancelled, as soon as the running total
 * passes the limit, so an oversized body is never held in memory in full.
 *
 * Memory, in two phases:
 * - While reading, the kept chunks total at most the limit; the chunk that
 *   crosses it is dropped before it is kept.
 * - While merging, the kept chunks and the new contiguous buffer exist
 *   together, so body data alone can reach about twice the body size
 *   (about 128 KiB at the limit). Each chunk's own object, and the later
 *   UTF-8 decode and JSON parse, cost extra on top of that.
 * A stream that fails partway throws; the intake answers 400.
 *
 * The returned bytes are exactly the bytes received, in order, with nothing
 * decoded or re-encoded, so the signature check runs on the original body.
 */

/**
 * 64 KiB. See docs/linear-intake.md ("Body-size limit") for the reasoning.
 * A registered request comment is under 1 KiB. A normal `Comment.create`
 * delivery is estimated, from Linear's documented example and not yet
 * measured, at a few KiB. The CPU cost of reading and parsing a body near
 * the limit on Workers has not been measured either.
 */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

export type BodyReadResult =
  | { ok: true; bytes: ArrayBuffer }
  | { ok: false; reason: "too_large"; declared: boolean };

const DECIMAL = /^\d+$/;

/**
 * Returns the declared length only when the header is a plain decimal
 * number. Anything else is treated as absent: it is never trusted to lower
 * the limit and never used to reject a body that is within the limit.
 */
function declaredLength(header: string | null): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (!DECIMAL.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : Number.POSITIVE_INFINITY;
}

export async function readBodyWithLimit(request: Request, limit = MAX_WEBHOOK_BODY_BYTES): Promise<BodyReadResult> {
  const declared = declaredLength(request.headers.get("content-length"));
  if (declared !== null && declared > limit) {
    // Refuse without reading. Cancelling tells the runtime the rest of the
    // body is not wanted.
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: "too_large", declared: true };
  }

  const stream = request.body;
  if (stream === null) return { ok: true, bytes: new ArrayBuffer(0) };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large", declared: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: bytes.buffer };
}
