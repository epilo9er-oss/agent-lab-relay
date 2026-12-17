/**
 * Linear webhook signature check.
 *
 * Linear signs every delivery with a hex-encoded HMAC-SHA256 of the raw body
 * bytes, sent in the `Linear-Signature` header. The check runs on the bytes
 * exactly as received, before the body is parsed, so re-serialized JSON can
 * never pass in place of the original.
 */
const HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/**
 * Returns true only when `header` is the HMAC-SHA256 of `rawBody` under
 * `secret`. A missing or badly formed header is a failed check, not an error.
 * `crypto.subtle.verify` compares in constant time.
 */
export async function verifyLinearSignature(
  rawBody: ArrayBuffer,
  header: string | null,
  secret: string,
): Promise<boolean> {
  if (header === null || !HEX_SHA256.test(header)) return false;
  const key = await importKey(secret);
  return crypto.subtle.verify("HMAC", key, hexToBytes(header), rawBody);
}

/** Computes the signature Linear would send. Used by tests and fixtures. */
export async function signLinearBody(rawBody: ArrayBuffer | string, secret: string): Promise<string> {
  const bytes = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  const mac = await crypto.subtle.sign("HMAC", await importKey(secret), bytes);
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
