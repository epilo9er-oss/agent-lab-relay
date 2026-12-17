# Stage 0 mock integration test

This note records the stage 0 check: retries, concurrency and duplicate results, run end to end in local mock mode with synthetic data. It decides whether the relay may move on to a test with real Linear deliveries. It does not cover a deployment, a real webhook, or a real bot.

## What runs

`test/age30-integration.test.ts` drives the real code path for every case:

1. A signed Linear `Comment` delivery goes through `handleLinearEvent` (size, signature, time window, scope) into the `RelayStore` Durable Object.
2. The send step (`dispatchDue`, or the `alarm()` handler itself) claims the send right.
3. The reference goes through the per-bot routing (`routeByTarget`) and the Grok adapter (`createGrokSender`) with the synthetic connection. Only the HTTP transport is replaced: it writes the request to SQLite with the key masked and answers locally (`RelayStore.mockSender`).
4. Result replies come back through the same intake, and the sequence is read through the `GET /v1/muse/signal` handler.

One scenario (case 6) also goes through the Worker's own routes and the real `alarm()` handler.

All IDs, secrets, keys and comment texts are synthetic fixtures. The Grok URL uses the reserved `.invalid` domain.

## How to reproduce

```sh
npm ci
npx vitest run test/age30-integration.test.ts   # this check only
npm run check                                    # typecheck + whole suite
```

## Results

| # | Case | Expected | Measured |
| --- | --- | --- | --- |
| 1 | Body changed after signing, wrong signature, other secret, no header | 401, nothing saved, 0 sends | 401 `invalid_signature`, no rows, 0 sends |
| 1 | Receive time minus `webhookTimestamp` = +60,000 / -60,000 ms | accepted, 1 send | 200 `accepted`, 1 send each |
| 1 | Receive time minus `webhookTimestamp` = +60,001 / -60,001 ms | 401, 0 sends | 401 `stale_timestamp`, 0 sends each |
| 1 | Issue outside the allowed list | no work | 200 `ignored issue_not_allowed`, 0 sends |
| 1 | Allowed issue the request is not registered on | no work | 200 `held issue_mismatch`, 0 sends |
| 1 | `action=update` / `remove`, before and after the request | no new work | 200 `ignored not_create`; total 1 send |
| 1 | Same request ID in another root comment, before and after the send | held, first comment kept | 200 `held conflicting_comment`; first comment fixed; 1 send |
| 1 | Two root comments with the same request ID at once | one fixed | 1 `accepted`, 1 request, 1 send |
| 2 | 503 on first save, retry at 61 s: body time kept, delivery ID kept | 401, 0 sends | 401 `stale_timestamp`, 0 sends |
| 2 | Body time kept, delivery ID replaced | 401, 0 sends | 401 `stale_timestamp`, 0 sends |
| 2 | Body time updated (re-signed), delivery ID kept | saved once, 1 send | 200 `accepted`, 1 send |
| 2 | Body time updated (re-signed), delivery ID replaced | saved once, 1 send | 200 `accepted`, 1 send |
| 2 | First save committed, its answer lost (503), retry | original reservation kept, no extra send | retry `duplicate`, 1 send |
| 3 | Five concurrent send passes | 1 send | sent counts `[0,0,0,0,1]`, 1 send |
| 3 | Three concurrent `alarm()` runs plus one more | 1 send | 1 send, `acknowledged` |
| 3 | Reservation lost while pending: restored by the send step / by a redelivery | 1 send | `reservation_restored`, 1 send each |
| 3 | Reservation lost after a send attempt | no resend | `needs_check reservation_missing_after_attempt`, 1 send |
| 3 | Result arrives before the send call answers | result kept, late 200 ignored | `result_confirmed` seq 42, attempt `late=true`, 1 send |
| 3 | Result for a request never sent | held, no send | `held result_before_send`, 0 sends |
| 3 | Answer lost / timeout / unexpected 202, then redeliveries at 1 min and 1 h | no resend | `needs_check` (`send_failed` / `send_timeout` / `unexpected_status_202`), 1 send |
| 3 | Restart while sending | no resend | `needs_check send_interrupted`, late answer ignored, 1 send |
| 4 | R1, R1 again (same and new delivery ID), separate R2 | seq 41 → 42 → 42 → 42, final `duplicate_result_held` | signal reads `[41, 42, 42, 42]`; R1 `result_confirmed`, R1 again `duplicate`, R2 `held duplicate_result`; first result R1, conflict R2; 1 send |
| 5 | `held` after 429 / 400 / 500 / 503 / `no_connection`, then late R1 | `result_after_close`, seq stays, no resend | `held result_after_close`, seq 41; 1 send (0 for `no_connection`) |
| 5 | `needs_check` after lost answer / 202 / no result in 10 min, then late R1 before expiry | confirmed, seq +1, no resend | `result_confirmed`, seq 42, 1 send |
| 5 | `needs_check`, then a result after expiry | not confirmed | `held result_after_close`, seq 41, then `expired` |
| 6 | Worker → store → `alarm()` → Grok adapter → result → signal | 7 body fields, key masked, seq 1 | body keys exactly `v, kind, request_id, issue, comment_id, thread_root_id, expires_at`; `Authorization: Bearer [redacted]`; signal `{"v":1,"seq":1}` |
| 6 | Secrets and comment text | never stored or answered | neither key nor signing secret nor comment text appears in any table or response body |

A redelivered R2 is answered `duplicate` (the same comment seen again); the request stays `duplicate_result_held`.

Mutation check: loosening the time window to `>=`, accepting results after `held`, adding a field to the Grok body, or storing the key unmasked each makes this file fail.

## Zero external calls

- Every fetch from the Workers runtime that is not a binding goes to the miniflare `outboundService` in `vitest.config.ts`, which records and refuses it. `test/setup.ts` fails any test that made one, and case 6 also checks the record is empty.
- The only transport the Grok adapter gets in these tests writes to SQLite; the address is under `.invalid`.
- The whole suite was also run in a network namespace with only the loopback interface and no proxy variables. All tests passed.
- Tests bind `RELAY_DISPATCH=off`, so platform alarms never send on their own. Scenarios that need the alarm turn sending on for one object only and clear its alarm at the end.

## Stage 0 verdict

All cases pass. Nothing failed, so nothing blocks the next stage on these grounds. Moving on still needs its own approval.

## Only a real environment can confirm

- Whether Linear resends with a new `webhookTimestamp` and a new `Linear-Delivery`, and at what times.
- The real payload fields: organization, issue and parent IDs, `createdAt` and its precision, how the editor changes the comment text.
- Real Durable Object alarm retries and restarts, and the 5 s answer budget under real load.
- How Grok's routine answers (status codes, timeouts) and whether it de-duplicates by request ID.
- Muse's hook, push delivery, and reporting to the first conversation.
