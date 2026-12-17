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

`field_observations` in the `RelayStore` Durable Object gets one row per delivery that passed the size, signature, envelope, timestamp, and delivery-ID checks (any answer from 200 or 503 on). Deliveries answered 400, 401, or 413 are not stored; their status is in Workers Logs.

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
| `compared_request_id` | set when a top-level comment carries a registered request header |
| `comment_match` | text (CRLF -> LF) equals the registered text (1/0) |
| `first_mismatch_at` | code point index of the first difference |
| `expected_around`, `actual_around` | up to 3 code points on each side of it, as `U+XXXX` |
| `status`, `outcome`, `reason` | the answer sent to Linear |

The comment body, any other payload value, the signature, and the Secrets are never stored. Writing a row is best effort (1 s limit) and never changes the answer.

Read it in the Cloudflare dashboard (Durable Objects, Data Studio, object `default`) with `SELECT` only:

```sql
SELECT * FROM field_observations ORDER BY seq;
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
