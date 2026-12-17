# Linear webhook intake: body-size limit and internal event format

This note covers `POST /v1/linear/events` in local mock mode. All IDs and secrets in the code and tests are synthetic.

## Order of checks

| Step | Check | Result |
| --- | --- | --- |
| 0 | Body larger than 64 KiB, counted on the bytes actually read | 413 `body_too_large` |
| 1 | HMAC-SHA256 of the raw body bytes does not match `Linear-Signature` | 401 |
| 2 | Body is not UTF-8 JSON, `webhookTimestamp` is not an integer, `Linear-Delivery` is missing or over 200 characters | 400 |
| 3 | `webhookTimestamp` is more than 60,000 ms from now | 401 |
| 4 | Out of scope or ambiguous | 200 `ignored` or `held` (a receipt is saved) |
| 5 | Registered request comment | 200 `accepted` or `duplicate`; 503 if saving fails |

Nothing is saved or sent for a delivery answered 400, 401, or 413. The intake opens storage only at steps 4 and 5.

## Body-size limit

**Limit: 64 KiB (65,536 bytes) of request body.** A body of exactly 65,536 bytes is accepted; 65,537 bytes is refused with 413.

How the limit is enforced (`src/linear/body.ts`):

- The body is read from the stream and the bytes are counted as they arrive. When the running total passes the limit, reading stops, the stream is cancelled, and 413 is returned. At most the limit plus one stream chunk is held in memory.
- `Content-Length` is used only to refuse early: a plain decimal value above the limit is refused before anything is read. A missing, malformed (`abc`, `-1`, `1e3`, empty), or understated value is ignored, and the count of read bytes decides. A value that overstates a small body does not cause a refusal as long as it is within the limit.
- The bytes are returned unchanged, so the signature check still runs on the exact bytes received. The size check runs before the signature check, so an oversized body is refused without computing an HMAC over it.

Why 64 KiB:

| Input | Size |
| --- | --- |
| Registered request comment (the only comment that creates work) | under 1 KiB |
| `Comment.create` envelope without the comment text, estimated from Linear's documented example | about 0.8 KiB |
| The same with a 3,000-character Korean comment (3 bytes per character in UTF-8) | about 10 KiB |
| The same with a 20,000-character Korean comment | about 60 KiB |
| Workers request body limit (Free and Pro plans) | 100 MB |
| Workers memory per isolate | 128 MB |
| Workers CPU time per request on the Free plan | 10 ms |

- A normal delivery is a few KiB, so 64 KiB leaves more than 20 times that headroom, and also fits long review comments posted on an allowed issue.
- The relay only needs the small request comment. A larger limit would buy nothing for intake, while every body that is read in full costs memory, an HMAC, and a JSON parse. 64 KiB keeps that cost small on the 10 ms Free plan CPU budget.
- The platform limits (100 MB, 128 MB) are far above it, so they are not what protects the relay; this limit is.

Not confirmed until real Linear payloads are measured:

- Whether a real `Comment.create` payload contains more than the documented example, such as a rich-text copy of the comment (`bodyData`), an `issue` object, or attachment data. Any of these would raise the real size of a long comment, possibly past 64 KiB for comments of about 10,000 Korean characters or more.
- Linear does not document a maximum webhook payload size or a maximum comment length.

The limit is one constant, `MAX_WEBHOOK_BODY_BYTES`, so it can be changed after those measurements without touching the rest of the intake.

### What a 413 means for Linear

Linear treats any response other than 200, and any response slower than 5 seconds, as a failed delivery. It retries a failed delivery up to 3 times, after 1 minute, 1 hour, and 6 hours, and may disable a webhook whose URL keeps failing; a disabled webhook has to be re-enabled by hand. An oversized body is the same on every retry, so a genuine oversized delivery is refused 4 times in total. Linear does not say how many failures lead to disabling.

Before deployment, measure real payload sizes and decide between keeping 413 and answering an oversized body with 200 without reading or saving it. A 200 avoids retries and the risk of disabling, but the size check runs before the signature check, so the relay cannot tell whether such a body really came from Linear either way. Request comments are far smaller than the limit, so an oversized delivery is never one that should create work.

## Internal event format

After a delivery passes every check and matches a registered request, the intake builds one `RelayCommentEvent` (`src/linear/event.ts`). Later stages read this shape instead of Linear's raw payload.

| Field | Required | Type | From | When missing, null, or invalid |
| --- | --- | --- | --- | --- |
| `source` | yes | `"linear"` | constant | n/a |
| `deliveryId` | yes | string, 1 to 200 characters | `Linear-Delivery` header | 400 `malformed_delivery_id` |
| `webhookId` | yes | string | `webhookId` | missing, null, or empty: 200 `held` (`ambiguous_source`); other value: 200 `ignored` |
| `organizationId` | yes | string | `organizationId` | missing, null, or empty: 200 `held` (`ambiguous_organization`); other value: 200 `ignored` |
| `kind` | yes | `"comment.create"` | `type` and `action` | any other type or action: 200 `ignored` |
| `issueId` | yes | string | `data.issueId` | missing, null, or empty: 200 `held` (`ambiguous_comment`) |
| `commentId` | yes | string | `data.id` | missing, null, or empty: 200 `held` (`ambiguous_comment`) |
| `parentCommentId` | no | string or null | `data.parentId` | missing or null: `null`, a top-level comment (held if a `data.parent` value is present); empty string or another type: 200 `held`; a non-empty string: a reply, 200 `ignored` |
| `body` | yes | string, as delivered | `data.body` | not a string: 200 `held` (`ambiguous_comment`) |
| `webhookTimestamp` | yes | integer, ms since the epoch | `webhookTimestamp` | missing, null, or not an integer: 400; more than 60 s from now: 401 |
| `eventCreatedAt` | no | ISO 8601 string or null | top-level `createdAt` | missing, null, or unparseable: `null`. Informational only; no decision uses it |
| `receivedAt` | yes | ISO 8601 string | relay clock | always set |

Only top-level registered request comments become events today, so `parentCommentId` is always `null`. The field is part of the shape so that reply handling, a later step, does not need a new format.

Other payload fields, such as `actor`, `url`, and `data.userId`, are not copied into the event.

### Keeping the event independent of any bot

The event records only what happened in Linear and when the relay saw it. It has no reviewer address, call format, model name, or credential for any bot. Which bot is asked, and how, comes from the registered request (`target`) and is decided by later stages. Adding another bot therefore leaves this type and the intake unchanged; only the part that calls that bot would be new. This change adds no adapter, bridge, or plugin layer.
