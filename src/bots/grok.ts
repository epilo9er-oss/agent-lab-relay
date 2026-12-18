import type { DispatchRef, DispatchSender, SendOutcome } from "../dispatch";

/**
 * Grok Bot adapter: turns one claimed reference into Grok's v1
 * `review_request` call and reads the answer.
 *
 * What this file does not do: decide whether a request may be sent (the
 * store does that, from the registration and the send right), choose the
 * address (fixed by the deployment, never taken from an event or a
 * comment), or retry (a request is sent at most once).
 */

/** The JSON body Grok receives. Only references: no comment text, no secrets. */
export interface GrokReviewRequest {
  v: 1;
  kind: "review_request";
  request_id: string;
  /** Linear issue the relay verified the request comment on (its UUID). */
  issue: string;
  /** The request comment. */
  comment_id: string;
  /** The thread root; equal to `comment_id` for a top-level request. */
  thread_root_id: string;
  expires_at: string;
}

/**
 * Where and how to call Grok. The URL is fixed per deployment; the key is
 * a Workers Secret, kept apart from the Linear signing secret.
 */
export interface GrokConnection {
  url: string;
  bearerKey: string;
}

/** Makes one HTTP request. The relay's only implementations make no network call. */
export type HttpTransport = (url: string, init: RequestInit) => Promise<Response>;

/** Names a deployment would use. No value is stored in this repository. */
export interface GrokEnv {
  /**
   * Workers Secret: the fixed Grok routine webhook URL. Kept as a Secret
   * (AGE-32) so the address is not in the public repository or config.
   */
  GROK_WEBHOOK_URL?: string;
  /** Workers Secret: the Bearer key of that routine. */
  GROK_WEBHOOK_KEY?: string;
}

const MIN_KEY_LENGTH = 16;

/** Builds the request body from the reference, copying only the allowed fields. */
export function buildGrokReviewRequest(ref: DispatchRef): GrokReviewRequest {
  return {
    v: 1,
    kind: "review_request",
    request_id: ref.requestId,
    issue: ref.issueId,
    comment_id: ref.commentId,
    thread_root_id: ref.threadRootId,
    expires_at: ref.expiresAt,
  };
}

/**
 * Reads an HTTP answer. Only 200 means accepted, and accepted is not a
 * result or proof that work started.
 *
 * - 200: acknowledged.
 * - 429: refused (`rate_limited`) -> held.
 * - Any other 4xx or 5xx: refused (`http_<status>`) -> held. The target
 *   answered and did not accept; an operator looks before anything else.
 * - Anything else (other 2xx, 1xx, 3xx): the answer does not say whether
 *   the request was accepted -> unknown -> needs_check.
 *
 * A thrown transport error or a timeout never reaches this function; the
 * store treats it as a lost response (needs_check).
 */
export function interpretGrokResponse(status: number): SendOutcome {
  if (status === 200) return { kind: "acknowledged" };
  if (status === 429) return { kind: "refused", reason: "rate_limited" };
  if (status >= 400 && status <= 599) return { kind: "refused", reason: `http_${status}` };
  return { kind: "unknown", reason: `unexpected_status_${status}` };
}

/**
 * Checks a connection before any send: an https URL without user info, and
 * a key long enough not to be a placeholder typo. Throws on a problem; the
 * message never contains the key.
 */
export function validateGrokConnection(conn: GrokConnection): GrokConnection {
  const problems: string[] = [];
  let url: URL | null = null;
  try {
    url = new URL(conn.url);
  } catch {
    problems.push("url is not a URL");
  }
  if (url) {
    if (url.protocol !== "https:") problems.push("url must use https");
    if (url.username || url.password) problems.push("url must not contain credentials");
    if (url.hash) problems.push("url must not contain a fragment");
  }
  if (conn.bearerKey.length < MIN_KEY_LENGTH) problems.push("key is missing or too short");
  if (/[\s]/.test(conn.bearerKey)) problems.push("key must not contain whitespace");
  if (problems.length > 0) throw new Error(`Invalid Grok connection: ${problems.join("; ")}`);
  return conn;
}

/** Reads the connection from a deployment's variables and secrets. */
export function grokConnectionFromEnv(env: GrokEnv): GrokConnection {
  return validateGrokConnection({ url: env.GROK_WEBHOOK_URL ?? "", bearerKey: env.GROK_WEBHOOK_KEY ?? "" });
}

/**
 * A sender for Grok. The connection is validated once here; the URL used
 * for every call is that one, whatever the reference says.
 */
export function createGrokSender(conn: GrokConnection, transport: HttpTransport): DispatchSender {
  const { url, bearerKey } = validateGrokConnection(conn);
  return {
    async send(ref: DispatchRef): Promise<SendOutcome> {
      const res = await transport(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearerKey}`,
        },
        body: JSON.stringify(buildGrokReviewRequest(ref)),
        // A redirect is not followed: it would send the key somewhere else.
        redirect: "manual",
      });
      // The body is not needed; only the status decides.
      await res.body?.cancel();
      return interpretGrokResponse(res.status);
    },
  };
}
