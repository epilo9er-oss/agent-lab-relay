# Grok sender and Muse signal

This note covers how the relay reaches each reviewer bot: the Grok Bot adapter (the relay calls Grok) and the Muse signal (Muse reads a number from the relay). It applies to local mock mode. Every value in the code and tests is synthetic, and nothing here makes a network call.

## Common processing and bot adapters

| Layer | Where | Knows about |
| --- | --- | --- |
| Common processing | `src/linear/`, `src/relay-store.ts`, `src/dispatch.ts` | Linear signature and time, approved scope, duplicates, send right, request states, results and the sequence. No bot address, key or call format |
| Connections | `src/bots/connections.ts` | How each registered target label is reached: `webhook` (the relay calls it) or `signal` (it reads `GET /v1/muse/signal`) |
| Grok adapter | `src/bots/grok.ts` | Grok's v1 `review_request` body, its fixed URL and Bearer key, and how to read its HTTP answer |

Organisational roles (PM, reviewer, co-COO) are not in the code. They live in the role table and approval records, so a role change does not change a connection, and a connection change does not hand an open request to another bot.

A label is sent to only if it is a `webhook` connection with an adapter. Any other label (including `Muse`, or a label with no entry) is refused before any call and the request is `held` with `refused:no_connection`.

Adding a bot later means one entry in `BOT_CONNECTIONS` and, for a webhook bot, one adapter implementing `DispatchSender`. There is no generic framework, no bridge, no scheduled AI run and no Linear polling.

## Grok sender

### What is sent

The store decides whether a request may be sent (registered, active, unexpired, and only the run that wins the send right). The adapter then makes one `POST`:

```json
{
  "v": 1,
  "kind": "review_request",
  "request_id": "R-0000-0001",
  "issue": "00000000-0000-4000-8000-0000000000a1",
  "comment_id": "00000000-0000-4000-8000-000000000001",
  "thread_root_id": "00000000-0000-4000-8000-000000000001",
  "expires_at": "2099-12-31T14:59:00.000Z"
}
```

Only these seven fields, copied one by one. No comment text, no question, no target label, no attempt ID and no secret. `issue` is always the Linear issue UUID the relay verified the request comment on, never the display key (such as `AGE-00`); a UUID does not change when an issue moves to another team. Every UUID in this repository is synthetic (`00000000-0000-4000-8000-…`). Grok looks everything up again through its own authenticated Linear connection; the body only says where to look.

Headers: `content-type: application/json` and `authorization: Bearer <key>`. Redirects are not followed (`redirect: "manual"`), so the key cannot be forwarded elsewhere.

### URL and key

| Value | Kind | Name a deployment would use |
| --- | --- | --- |
| Grok routine URL | Workers Secret, fixed per deployment (kept out of the repository) | `GROK_WEBHOOK_URL` |
| Grok Bearer key | Workers Secret | `GROK_WEBHOOK_KEY` |
| Linear signing secret | Workers Secret, separate from the Grok key | (registered with the intake scope) |

The URL is never taken from an event, a comment or a reference. `validateGrokConnection` requires `https`, no user info and no fragment in the URL, and a key of at least 16 characters without whitespace; its error message never contains the key.

No real value is in this repository. Local mock mode uses `MOCK_GROK_CONNECTION` (`src/bots/mock-grok.ts`): a `.invalid` URL and a fake key. Registering real values (`wrangler secret put`) is a deployment step and is not part of this change.

### What the answer means

| Answer | Outcome | Request state |
| --- | --- | --- |
| HTTP 200 | accepted | `acknowledged`. Not a result and not proof that work started; the sequence does not move |
| HTTP 429 | refused, `rate_limited` | `held` (`refused:rate_limited`) |
| Any other 4xx or 5xx | refused, `http_<status>` | `held` (`refused:http_<status>`) |
| Any other status (other 2xx, 1xx, 3xx) | unknown, `unexpected_status_<status>` | `needs_check` |
| Transport error, connection lost | unknown, `send_failed` | `needs_check` |
| No answer within the send timeout (10 s) | unknown, `send_timeout` | `needs_check` |

None of these sends again, and both states wait for a person, but a result that arrives later is handled differently:

| State after the send | A valid result that arrives later | Sequence |
| --- | --- | --- |
| `held` (429, any other 4xx or 5xx, `no_connection`) | `held` (`result_after_close`): not confirmed | unchanged; Muse is not woken |
| `needs_check` (lost answer, timeout, unexpected status) | Confirmed as the first result if it arrives before expiry | +1 |

So after a `held` send, an operator who finds a real result in Linear has to handle it by hand; the relay will not raise the sequence for it. 5xx stays in `held`: Grok's routine documentation says any answer other than 200 means no run started.

### Real sending stays off

In local mock mode the only transport is the recording transport in `RelayStore.mockSender`: it writes the request to the `mock_sends` table (the key replaced by `Bearer [redacted]`) and answers 200, with no network call. `src/outbound.ts` still blocks the `/mock/notify` demonstration. The one real transport (`src/bots/http.ts`, AGE-32) is used only in field-grok mode with every switch on, and only for the one configured Grok URL; see [grok-dispatch.md](grok-dispatch.md). Tests fail on any request that reaches the network boundary (`test/setup.ts`).

## Muse signal

### `GET /v1/muse/signal`

```json
{"v":1,"seq":42}
```

| Rule | How |
| --- | --- |
| Only `v` and `seq` | The 200 body is built from those two fields only. No pending flag, issue, comment or account ID, comment text or key |
| `seq` is a non-negative safe integer | Checked before every answer; anything else is 503 (`signal_unavailable`) and Muse keeps its last good value. The store also stops at `Number.MAX_SAFE_INTEGER`: only a result that would actually raise the sequence is held there (`sequence_limit`), with nothing confirmed or recorded; every other result rule (same result, second result, result before send or after close) applies first, unchanged |
| Not cached | `Cache-Control: no-store` on every answer, including errors |
| Excessive polling limited | A token bucket in the Durable Object: 5 reads at once, one more every 12 s. Over the limit: 429 with `Retry-After`. A refused read skips the SQL read. Muse's 60 s polling uses one read a minute |
| Read only | Reading never changes the sequence |
| Other methods | 405 with `Allow: GET`. The query string is ignored |

The route exists only in local mock mode and in the `field-muse` test mode (AGE-33, [muse-hook.md](muse-hook.md)); in any other mode it is 404 and opens no store. Each served read is counted per minute in `signal_reads` (counts only); refused reads are not written.

What the bucket does and does not protect:

- It saves the SQLite read for reads over the limit. It does not reduce requests: every read, refused or not, still counts as one Worker request and one Durable Object request, so it does not keep a deployment within the free-tier request limits.
- It is global for the environment (one Durable Object), not per client, and lives in memory, so it starts full after a restart.
- Muse can get 429 too. Anyone who knows the URL and reads more than about five times a minute uses up the bucket, and Muse's reads are then refused until it refills. Muse's hook must keep its last good value on 429 or 503 and follow `Retry-After`.

A per-client limit in front of the Worker is to be decided before any public deployment; this change keeps the bucket as it is.

### Muse's confirmation reply does not change the sequence

After checking a Grok result, Muse leaves one reply in the same thread. Its first line uses the work type `PM 확인`, never `검토 결과`:

```text
[Muse | 공동 COO · PM | PM 확인 · 요청 R-0000-0001]
```

| First line, third field | Parser | Handling |
| --- | --- | --- |
| `검토 결과 · 요청 R-…` | `src/linear/result.ts` | Checked as a review result |
| `PM 확인 · 요청 R-…` | `src/linear/confirmation.ts` | Recorded as `ignored` (`confirmation_reply`); never a result, never changes the sequence or the request |
| Anything else | | Ignored as an ordinary reply (`not_top_level`) |

The relay checks only the first line. Muse's own check before reusing an existing reply (AGE-33) also needs the `요청 ID:` and `결과 댓글 ID:` lines on lines 2 and 3 (`parseConfirmationComment`); see [muse-hook.md](muse-hook.md).

The two patterns cannot both match one line, and the tests check near misses such as `검토 결과 확인 · 요청` (neither). A Muse reply that reused the result header would be counted as a second valid result and stop the request (`duplicate_result_held`); a test shows this, which is why the work types must stay apart.

## Not covered here

- Real Grok calls, the real URL and key, webhook registration and deployment. The field-grok test mode that can make the real call is described in [grok-dispatch.md](grok-dispatch.md).
- Whether Grok's routine answers 200 immediately, and its real error codes.
- A platform-level, per-client rate limit (for example a Cloudflare rate-limiting rule or binding in front of the Worker). The bucket above still costs one Worker and one Durable Object request per read.
- Muse's own hook state (`seen`, `processed`), its ledger and the report to the first conversation: see [muse-hook.md](muse-hook.md) (AGE-33).
