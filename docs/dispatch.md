# Send step, failures, and review results

This note covers how the relay sends a saved review request at most once, what happens when sending fails, and how review results and the result sequence are stored. It applies to local mock mode. All IDs in the code and tests are synthetic, and the only sender is an in-process mock that makes no network call.

## Principles

- Receiving a request never sends it. The intake saves a pending request and a one-shot reservation; the internal event and the `onEvent` hook are for observation only.
- Sending is driven by the saved reservation and the Durable Object alarm. Only the run that wins a conditional update gets the send right, and that update commits before the send starts. No transaction is open during a network call.
- If it is unclear whether a send arrived, the relay never sends again on its own. A person checks instead.
- A late answer never overwrites a stored result or a later state.
- The result sequence only goes up, by one, together with storing a request's first valid result.
- Nothing here names a bot, an address, a credential, or a call format. A sender for a particular bot implements `DispatchSender` (`src/dispatch.ts`) separately; the Grok adapter and the routing by target are described in [bots-and-signal.md](bots-and-signal.md).

## Request states

| State | Entered when | Next |
| --- | --- | --- |
| `pending` | The intake saved the request and its reservation | The alarm claims the send right, or a re-check cancels or expires it |
| `sending` | One run's conditional update won the send right | One send call. The outcome is applied only if the row is still in this state for this attempt |
| `acknowledged` | The sender reported acceptance (for HTTP, a 200) | Wait for a result. Acceptance is not a result |
| `needs_check` | The send failed, its answer was lost or timed out, the send was cut off (restart, or its outcome could not be saved), or no valid result came within 10 minutes of sending | No automatic resend. A valid result before expiry is still matched |
| `held` | The target refused, or a result arrived for a request that was never sent | An operator looks at it |
| `result_confirmed` | The first valid result was stored and the sequence went up | Later results are compared against it |
| `duplicate_result_held` | A second, different valid result was found | Both IDs are kept; automatic handling stops |
| `expired` | The registered expiry passed before a result | No new send and no sequence change |
| `cancelled` | The request was no longer registered or active at send time | No send |

`check_reason` records why a request left the normal path (for example `send_failed`, `send_timeout`, `send_interrupted`, `no_result_in_window`, `refused:<reason>`, `request_expired`, `result_before_send`, `duplicate_result`). An earlier reason is kept when a later state change happens.

## How the send right is claimed

The alarm handler runs `dispatchDue`. In one synchronous transaction (transaction A) it:

1. Sweeps stale states: a `pending` row without a reservation gets it back if it is still registered, active and unexpired and no send attempt exists for it; otherwise it is closed (`cancelled`, `expired`) or, if an attempt exists, moved to `needs_check` (`reservation_missing_after_attempt`). A `sending` row whose attempt is not running in this instance becomes `needs_check` (`send_interrupted`); an `acknowledged` row 10 minutes after sending becomes `needs_check` (`no_result_in_window`); a `pending`, `acknowledged` or `needs_check` row past its expiry becomes `expired`.
2. Reads due reservations of `pending` requests.
3. Re-checks each one right before sending: still registered, still active, and not expired (the earlier of the registered and the stored expiry). Otherwise it becomes `cancelled` or `expired` and its reservation is removed.
4. Claims the send right with a conditional update and uses up the reservation:

```sql
UPDATE intake_requests
SET status = 'sending', send_attempt_id = :attempt, send_started_at = :now, state_changed_at = :now
WHERE request_id = :request AND status = 'pending'
RETURNING request_id;
-- only if exactly one row came back:
DELETE FROM dispatch_reservations WHERE request_id = :request;
INSERT INTO dispatch_attempts (attempt_id, request_id, started_at) VALUES (:attempt, :request, :now);
```

Transaction A commits. The attempt is then marked as running in memory before the first `await`, and the send call starts outside any transaction, with a timeout (10 s by default).

When the send call ends, transaction B applies the outcome only if the request is still `sending` for the same attempt:

```sql
UPDATE intake_requests
SET status = :next, check_reason = :reason, state_changed_at = :now, acknowledged_at = ...
WHERE request_id = :request AND status = 'sending' AND send_attempt_id = :attempt
RETURNING request_id;
```

If no row comes back, the answer is late (for example a result already confirmed the request). It is written to `dispatch_attempts` with `late = 1` and changes nothing else.

Why this sends at most once:

- A Durable Object runs one synchronous transaction at a time, so two alarm runs cannot both read the row as `pending` and both update it. The conditional update states the rule explicitly and stays correct if the code around it changes.
- The reservation is deleted in the same transaction as the claim, and reservations are restored only while the request is `pending`, so a redelivered request comment cannot bring a sent request back.
- A run that finds another run's send still in flight in this instance leaves it alone. A `sending` row with no live send can only come from a restart or a failed save of the outcome; it becomes `needs_check`, never a resend. The design accepts that one request may then be held although it did arrive, in exchange for no duplicate.

### Alarm scheduling

A Durable Object has one alarm. After each intake save, send pass, and result, the store sets the alarm to the earliest of:

- a pending reservation's due time, or now for a pending request whose reservation is missing;
- for a send that is still running, the end of its 10-minute window or its expiry, whichever is earlier (but not sooner than one send timeout from now);
- for a send that was cut off, now;
- the end of an acknowledged request's 10-minute window;
- the expiry of any open request.

It clears the alarm when nothing is open. There is no fixed polling interval.

**Recovery alarm while sending.** After transaction A claims a send right and before the send call starts, the alarm is set by the same rule. A running send therefore always has an alarm at the end of its window or at its expiry. Because every later re-arm (from another delivery, a result, or the end of the send) counts running sends too, none of them can drop or postpone that time. If the instance dies mid-send, that alarm alone finds the `sending` row with no live send and marks it `needs_check`; no new Linear event is needed, and nothing is resent. If that alarm cannot be set, no send starts: the run drops only the live-send marks it added and throws. The claimed rows stay `sending` with no live send, so the next run marks them `needs_check` and sends nothing, and they do not keep the alarm firing every 10 s.

**When the alarm handler throws.** `alarm()` catches the error and re-arms itself 1, 2, 4, 8 and 16 minutes later, then stops. A retry only repeats the sweep and sends requests that are still `pending` with a reservation, so it never resends. After the retries stop, the next intake delivery or result re-arms the alarm. If that re-arm fails too, `alarm()` throws, so the platform's own alarm retry takes over (Cloudflare retries an alarm only when the handler throws). The retry count is kept in memory, so a restart starts it again.

The expiry checked right before sending (the earlier of the registered and the stored one) is saved with the send right, so the recovery alarm and later sweeps use the same time.

Sending is on only when `RELAY_MODE` is `local-mock` and `RELAY_DISPATCH` is `mock` (set in `wrangler.jsonc`). Tests run with `RELAY_DISPATCH=off` so real-time alarms never fire on their own, and drive `dispatchDue` with injected clocks and senders.

## Failure cases

| Case | Result |
| --- | --- |
| The same request comment again, under any delivery ID, before or after sending | `duplicate`; still one send |
| Several alarm runs at once | One run sends; the others see the live send and do nothing |
| A reservation lost while `pending` | Restored by the next alarm run (or a redelivery) if still registered, active, unexpired and never attempted; then one send. Otherwise closed or `needs_check`, no send |
| The reservation and the alarm both lost | Nothing runs until the next event for this Durable Object (any delivery or result) re-arms the alarm; then as above. If no event comes, the request waits; with an expiry set, nothing is sent after it |
| The alarm handler throws | Re-armed with growing delays, at most 5 times; no resend. If the re-arm fails too, the error is thrown to the platform |
| The recovery alarm cannot be set before a send | No send; the run throws, and the next run marks the request `needs_check` (`send_interrupted`); no resend |
| Request deactivated or expired before its alarm | `cancelled` or `expired`; no send |
| The send call throws | `needs_check` (`send_failed`); no resend |
| No answer before the timeout | `needs_check` (`send_timeout`); a later answer is ignored |
| The target refuses | `held` (`refused:<reason>`) |
| The instance restarts during a send, or the outcome cannot be saved | Next sweep: `needs_check` (`send_interrupted`); no resend |
| No valid result within 10 minutes of sending | `needs_check` (`no_result_in_window`); a valid result before expiry still confirms |
| A result arrives before the send call answers | The result confirms; the late answer is recorded as late and changes nothing |

### Save timeout with a late commit (AGE-27 follow-up)

The intake answers 503 if saving takes more than 4 s, but the save itself is not cancelled and may still commit. Then the pending request and its reservation exist although Linear saw a failure.

- If Linear retries in time, the retry is a `duplicate` (200). The reservation is not duplicated.
- If the retry is refused by the 60-second timestamp check, or never comes, the saved reservation is still sent once by the alarm.
- Either order of retry and alarm gives exactly one send (tested both ways).

So a late commit can lead to a send that Linear's delivery log shows as failed, but never to two sends. Whether to send in that case or to hold it is a policy choice left open (see below).

## Review results

A result is a reply under the request comment whose first line is a review result header:

```text
[<name> | <role> | 검토 결과 · 요청 R-0000-0001]
요청 ID: R-0000-0001
원댓글 ID: <request comment ID>
상태: 완료
검토 결과: <non-empty text>
```

The name and role are not checked; on a shared account they prove nothing about the author. A PM confirmation reply (first line `[… | … | PM 확인 · 요청 R-…]`) is recorded as `ignored` (`confirmation_reply`) and never reaches these checks. Any other reply is still ignored as `not_top_level`.

### Checks

The intake first applies the usual signature, timestamp and scope checks, and requires the request ID to be registered, active and unexpired. The store then checks, in one transaction:

| Check | Fails as |
| --- | --- |
| A request with this ID was saved | 200 `ignored` (`unknown_request`) |
| The fields after the header follow the layout | 200 `held` (`result_malformed`) |
| Same issue; parent is the request comment; header and `요청 ID` equal the request; `원댓글 ID` equals the request comment | 200 `held` (`result_mismatch`) |
| `상태` is `완료` and the result text is not empty | 200 `held` (`result_incomplete`) |
| Written after the request comment, by Linear's `createdAt` (arrival order is not used) | earlier: `result_order_invalid`; missing or equal times: `result_order_unknown` |

A result that fails a check changes no state and is not counted as a candidate.

### Confirmation and the sequence

| Situation | Handling | Example sequence |
| --- | --- | --- |
| First valid result R1, request `sending`, `acknowledged` or `needs_check`, before expiry | Store R1 as the first result and raise the sequence by one, in one transaction | 41 → 42 |
| R1 delivered again (any delivery ID) | `duplicate`; nothing changes | 42 |
| A different valid result R2 after R1 was confirmed | Keep R1 and the sequence; record R2 and the time; `duplicate_result_held` | 42 |
| Two different valid results before any was confirmed | Confirm neither; record both IDs; `duplicate_result_held`, or the earlier state if the request was already closed or held (below) | 41 |
| A different valid result on an `expired`, `cancelled` or `held` request | Keep that state and its `check_reason`; record the second ID and the time in `conflict_result_id` / `conflict_at`; answer `held` (`duplicate_result`) | unchanged |
| A valid result for a request still `pending` | Hold it (`result_before_send`) and remove the reservation so it is never sent | unchanged |
| A valid result after the request closed (`expired`, `cancelled`, `held`) | `held` (`result_after_close`) | unchanged |
| A valid new result that would be confirmed while the sequence is at `Number.MAX_SAFE_INTEGER` | Checked only right before the increment, after every row above; nothing is confirmed or recorded; `held` (`sequence_limit`) | unchanged |

The same result comment again is always `duplicate` and changes nothing; a different one is always `held` (`duplicate_result`). Every valid result comment is kept in `result_candidates`, which is how a second result is noticed even when it arrives before the first is confirmed. The sequence lives in `result_signal` (one row, starts at 0, `CHECK (seq >= 0)`). The only statement that changes it is `UPDATE result_signal SET seq = seq + 1`, run in the same transaction that sets `first_result_id`; no code lowers it. `GET /v1/muse/signal` publishes it (see [bots-and-signal.md](bots-and-signal.md)).

## Not covered here

- A real sender for any bot, its address, credentials, or HTTP mapping; webhook registration; deployment.
- Publishing the sequence to a reader.
- Retention limits for `dispatch_attempts`, `result_candidates` and `mock_sends`.

## Not yet confirmed

- Whether Linear's `createdAt` on comment events has enough precision to order a fast reply after its parent. Equal times are held, which is safe but could hold a genuine result.
- Real Durable Object alarm timing and retries on Cloudflare. Tests use the local runtime, run scheduled alarms with `runDurableObjectAlarm`, and simulate a restart by clearing the instance's in-memory record of live sends; a real eviction mid-send is not reproduced.
- How the platform's own alarm retry interacts with an alarm re-armed or deleted by another event while a handler runs.
- Whether a request whose save committed after a 503 should still be sent (current behaviour) or held for a person.
- The send timeout (10 s) and the 10-minute window are proposed test values, not confirmed limits of any bot.
