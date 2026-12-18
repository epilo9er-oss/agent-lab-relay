# Field-observe mode (AGE-31)

`RELAY_MODE=field-observe` receives real Linear `Comment` webhooks, checks them exactly like the local mock intake, and records metadata about each delivery. It sends nothing. It exists for the stage 1 receive test.

## What runs

| Route | local-mock (local only) | field-observe (`env.test`) |
| -- | -- | -- |
| `GET /health` | `{"ok":true,"mode":"local-mock"}` | `{"ok":true,"mode":"field-observe"}` |
| `POST /v1/linear/events` | synthetic fixture | scope and secret from Workers Secrets |
| `/mock/events`, `/mock/notify` | yes | 404 |
| `GET /v1/muse/signal` | yes | 404 |
| Send step (alarm) | mock sender when `RELAY_DISPATCH=mock` | off, whatever `RELAY_DISPATCH` says |

In field-observe mode the synthetic fixture in `src/linear/mock-fixture.ts` is never used to verify or match a delivery. An accepted request is saved as `pending` with its reservation and stays there: no alarm is set and no send is attempted.

## Secrets

Both are Workers Secrets of the `test` environment. Neither belongs in `wrangler.jsonc`, `.dev.vars.example`, or any other file in this repository.

| Name | Value |
| -- | -- |
| `LINEAR_WEBHOOK_SECRET` | Signing secret shown on the Linear webhook (at least 16 characters). |
| `RELAY_INTAKE_SCOPE` | JSON, exactly the keys below. |

```json
{
  "webhookId": "<Linear webhook ID>",
  "organizationId": "<Linear workspace ID>",
  "allowedIssueIds": ["<test issue UUID>"],
  "requests": [
    {
      "requestId": "R-0000-0000",
      "issueId": "<test issue UUID>",
      "target": "Grok",
      "question": "<one-line question>",
      "expiresAt": "2026-12-31T23:59:00+09:00",
      "active": true
    }
  ]
}
```

Fail closed: if either Secret is missing, `RELAY_INTAKE_SCOPE` is not valid JSON, has a missing or extra key, a wrong type, no request, an expiry without a time zone, or any value of the synthetic fixture, or `validateIntakeConfig` rejects it, every delivery is answered `503 {"error":"intake_not_configured"}` before the body is read or storage is opened. Workers Logs gets one warning naming the failed checks, never a value. Linear treats 503 as a failed delivery and retries it.

## Observation table

`field_observations` in the `RelayStore` Durable Object gets one row per delivery that passed the size, signature, envelope, timestamp, and delivery-ID checks (any answer from 200 or 503 on). Deliveries answered 400, 413, or 401 for a bad signature are not stored; their status is in Workers Logs. A signed delivery refused 401 as stale is covered by the next section.

| Column | Meaning |
| -- | -- |
| `delivery_id`, `received_at` | `Linear-Delivery` header, relay clock (ISO) |
| `linear_timestamp` | `Linear-Timestamp` header as an integer, null if absent or not an integer |
| `webhook_timestamp` | body `webhookTimestamp` |
| `header_lag_ms`, `body_lag_ms` | relay clock minus each of the two timestamps |
| `processing_ms` | start of handling to the answer, before this row is written. The Workers clock moves only across I/O, so this is mostly storage time; Workers Logs has the full wall time |
| `body_bytes` | raw body size |
| `linear_event` | `Linear-Event` header (max 64 characters) |
| `top_keys`, `data_keys` | sorted key NAMES of the payload and of `data` (JSON array, max 100 names of 64 characters). No values |
| `created_at_match` | envelope `createdAt` equals `data.createdAt` (1/0, null if either is not a string) |
| `created_at_fraction_digits`, `data_created_at_fraction_digits` | digits after the decimal point |
| `crlf_count` | CRLF pairs in the comment body |
| `compared_request_id` | set only when the comment is compared (see below) |
| `comment_match` | text (CRLF -> LF) equals the registered text (1/0), null when not compared |
| `first_mismatch_at` | code point index of the first difference |
| `expected_around`, `actual_around` | each up to 7 code points: 3 before the difference, the differing one, 3 after, as `U+XXXX` |
| `status`, `outcome`, `reason` | the answer sent to Linear |

### What part of a comment is stored

The whole comment body is never stored. Part of one is, in a single case:

- **Compared:** a top-level comment (no `parentId`, no `parent`) from the approved webhook and workspace, `Comment` `create`, on the issue registered for the request named in its first line, with that request active and not expired. Any other comment (another issue copying the header, a reply, another webhook or workspace, an update) is not compared, and its row has all five comparison columns null.
- **Stored when compared and different:** up to 7 code points of the expected text and up to 7 of the received text around the first difference, as `U+XXXX`. They can be read back as those characters, so they are a fragment of the comment, not only a position. The expected text is the registered, non-sensitive request; the received fragment is at most 7 characters of what was posted.
- **Stored when compared and equal:** the request ID and `comment_match = 1` only.

No other payload value, the signature, or the Secrets are stored. Writing a row is best effort (1 s limit) and never changes the answer.

## Stale deliveries (401)

`field_stale_deliveries` gets one row when a delivery's signature is valid, it is in the approved scope (approved webhook and workspace, `Comment` `create`, an allowed issue), and it is refused `401 stale_timestamp` because `webhookTimestamp` is more than 60 s from the relay clock. It lets a Linear retry that keeps the first timestamp be matched with its first delivery.

| Column | Meaning |
| -- | -- |
| `delivery_id`, `received_at` | `Linear-Delivery` header, relay clock |
| `linear_timestamp`, `webhook_timestamp` | header and body timestamps |
| `header_lag_ms`, `body_lag_ms` | relay clock minus each |
| `comment_id` | `data.id` |

Nothing else is kept: no body, code point, signature, or Secret. A bad signature, 400, 413, or an out-of-scope delivery gets no row. The answer stays 401, and the row never saves a request, reservation, or sequence or sends anything. Writing it is best effort (1 s limit).

## Reading the tables

Read them in the Cloudflare dashboard (Durable Objects, Data Studio, object `default`) with `SELECT` only:

```sql
SELECT * FROM field_observations ORDER BY seq;
SELECT * FROM field_stale_deliveries ORDER BY seq;
SELECT * FROM intake_receipts ORDER BY seq;
SELECT request_id, status FROM intake_requests;
SELECT COUNT(*) FROM dispatch_attempts;  -- expected 0
SELECT COUNT(*) FROM mock_sends;         -- expected 0
```

## Deploy and stop

Deploying needs separate approval. The top level of `wrangler.jsonc` is the local mock and has no public address; never deploy it. The account is given by environment variable, not in the repository:

```sh
export CLOUDFLARE_ACCOUNT_ID=<account ID>
npx wrangler deploy --env test --dry-run   # check: RELAY_MODE "field-observe", RELAY_DISPATCH "off"
npx wrangler deploy --env test
npx wrangler secret put LINEAR_WEBHOOK_SECRET --env test
npx wrangler secret put RELAY_INTAKE_SCOPE --env test
```

The Worker is `agent-lab-relay-test` on `workers.dev`; the webhook URL is `https://agent-lab-relay-test.<subdomain>.workers.dev/v1/linear/events`. Preview URLs are off. Workers Logs is on for this environment only.

Stop: disable or delete the Linear webhook first, save the query results and logs, then `npx wrangler delete --env test` (this removes the Durable Object data too).
