# Muse hook and first-conversation report (AGE-33)

This note covers stage 3 of the design ("Muse alone"): Muse's lightweight hook reads the public sequence every 60 s, wakes Muse once when it rises, and Muse checks the result through its own authenticated Linear connection, leaves one confirmation reply and reports once to the conversation the user first asked in.

Everything in the code and tests is synthetic. Nothing in this repository deploys, sets a Secret, creates or enables a hook, posts to Linear or calls a bot. Each of those is a separate, approved step listed at the end.

## Who does what

| Part | Where | Status in this change |
| --- | --- | --- |
| Public sequence `GET /v1/muse/signal` (`{"v":1,"seq":N}` only) | Relay | Unchanged since AGE-29; now also served by the `field-muse` test mode |
| `field-muse` mode: intake + signal, no bot call, optional no-network stand-in send | Relay (`src/bots/muse-field.ts`, `env.muse`) | New |
| Served signal reads per minute (`signal_reads`) | Relay | New |
| Muse's confirmation reply recorded, never a result | Relay (`src/linear/confirmation.ts`) | Unchanged since AGE-29; used as evidence here |
| Hook: 60 s poll, compare, wake, Retry-After | Muse | Reference model in `src/bots/muse-hook.ts`; Muse builds and runs its own |
| Ledger: seen, processed, attempt, first-conversation reference, reply ID, report pending, report evidence | Muse | Reference model in `src/bots/muse-run.ts`; Muse keeps its own |
| Confirmation reply and report to the first conversation | Muse | Reference model; real behaviour unverified |

The two reference files are not imported by the Worker. They are the executable form of the rules below, so the mock tests can run them against the real relay code. The relay never reads Muse's ledger, and Muse's hook never holds a credential.

## field-muse mode (`env.muse`)

| | field-grok (AGE-32) | field-muse (AGE-33) |
| --- | --- | --- |
| Intake and observation | Secret scope, signature, time, scope, exact text | The same code |
| `GET /v1/muse/signal` | 404 | Served (same limiter, `no-store`) |
| Send step | One Grok call when every switch is on | Never a bot call. With every switch on, a stand-in: the request goes through the Grok adapter to the recording transport (`mock_sends`, key redacted) and is answered 200 locally, so it becomes `acknowledged` |
| Results and sequence | First valid result: sequence +1 | The same code |
| Deploy target | `env.grok` | `env.muse` (`agent-lab-relay-muse`), its own empty storage |

Stand-in switches, all required (any one missing keeps it off):

1. `RELAY_MODE` is `field-muse`.
2. `RELAY_DISPATCH` is exactly `standin` (`off` in `wrangler.jsonc`, so a plain deploy sends nothing).
3. The intake Secrets `LINEAR_WEBHOOK_SECRET` and `RELAY_INTAKE_SCOPE` load (the same rules as field-observe). The request's `target` must be `Grok`, because the stand-in goes through the Grok adapter.

After a stand-in send, the result reply must arrive within the observation window (10 minutes) and before the expiry; otherwise the request moves to `needs_check` (`no_result_in_window`) as in field-grok, which still confirms a later valid result before expiry.

With the stand-in off, an accepted request stays `pending`, a result reply is held `result_before_send`, and the sequence does not move. Each stand-in send writes one `standin_send` line to Workers Logs (request and attempt IDs and the outcome only).

Why a stand-in: stage 3 needs exactly one result to raise the sequence once, without calling Grok. With the stand-in on, the approved request comment and one result reply in its thread (in the result format) are enough. Who writes that result reply in the real test is a decision for the approval step (see "Before the real test").

The public signal limiter is still global for the environment (5 reads at once, one more every 12 s). Anyone who knows the `workers.dev` address can use it up, and Muse's reads then get 429 until it refills. A per-client limit in front of the Worker is still open; for a short isolated test the hook's Retry-After handling covers it, but it should be decided before any longer deployment.

## Served signal reads

Each served read adds one to its UTC minute in `signal_reads (minute, served)`. Reads refused by the limiter write nothing (a refused read still touches no table). The table has counts only: no address, header or body. It is the relay's own count of hook polls, kept apart from AI runs and Linear reads. Cost: one SQLite row write per served read (about 1,440 a day at 60 s).

## Hook rules (reference: `src/bots/muse-hook.ts`)

The hook makes at most one HTTP request per 60 s tick and never runs AI or reads Linear itself.

Hook state, written by the hook only:

| Field | Meaning |
| --- | --- |
| `seen` | Last good sequence read |
| `baseline` | Sequence taken as handled at the first good read |
| `attempt` | Latest wake: `seq`, attempt number `n`, `startedAt`. Saved before waking |
| `retryAt` | No request before this time (Retry-After) |
| `lastGoodAt` | Time of the last good read |
| `halted` | Set when the hook stops waking and needs a person; never cleared by the hook |

The hook reads, but never writes, three values from the ledger: `processed`, the last finished attempt, and the number of open entries.

| Situation | Hook does |
| --- | --- |
| `halted` set, or before `retryAt` | No request. A `halted` hook also never wakes if a read reaches the step some other way: state and reason stay as they were (`halted`) |
| 200 with exactly `{"v":1,"seq":N}` | Good read (below) |
| 200 with any other body (an extra field such as `pending`, another `v`, a bad number) | Keeps everything, ends quietly |
| 429 or 503 | Keeps `seen` and the rest; sets `retryAt` from Retry-After (seconds or HTTP date, at most 1 h); no Retry-After: next tick |
| Any other status, timeout | Keeps everything, ends quietly |
| First good read, nothing open, nothing processed | `seen = baseline = N`, no wake |
| First good read with an open entry or existing ledger progress | Halts (`baseline_with_open_entries`, `state_invalid`); never overwrites |
| `N < seen` | Halts (`sequence_decreased`) |
| `N == processed` | Ends quietly (`no_change`) |
| `N > processed`, last attempt unfinished | `seen = N`, no wake (`in_flight`) |
| `N > processed`, this sequence already tried and finished | No wake (`already_attempted`); a second try is AGE-34 |
| `N > processed` otherwise | Saves `seen = N` and attempt 1 for N, then wakes Muse once with N only |

Several steps in one interval wake once, for the latest value; the run checks every open entry.

## Muse run rules (reference: `src/bots/muse-run.ts`)

Ledger, written by the Muse run only:

| Field | Meaning |
| --- | --- |
| `processed` | Sequence whose Linear handling is done. Not "reported" |
| `finished` | Last finished attempt and its outcome |
| `linearRetryAt` | Linear asked to wait until this time |
| entry `requestId`, `issueId`, `rootCommentId`, `expiresAt` | What the user approved in the first conversation, and the request comment Muse posted |
| entry `conversationRef` | The first conversation. Reports go only there |
| entry `status` | `awaiting_result`, `report_pending`, `reported`, `stopped` |
| entry `resultCommentId`, `confirmReplyId` | The one valid result, Muse's confirmation reply |
| entry `report` | Report evidence (time, message reference), saved separately |
| entry `note` | Why stopped (`expired`, `duplicate_results`, `confirmation_mismatch`, `confirm_write_unknown`, `result_changed`), or the report state: `report_in_progress` (call started, arrival unknown), `report_failed`, `no_conversation_ref`. A `report_pending` entry with no note was never reported |

One run, after a wake for sequence N:

1. If the wake is not for the hook's current, unfinished attempt: stop, read nothing (`stale_wake`).
2. If Linear asked to wait and the time has not passed: finish the attempt (`linear_wait`), read nothing, `processed` unchanged.
3. For each `awaiting_result` entry: expired -> `stopped`. Otherwise read the replies under its request comment once. Valid results are replies under that comment with the result header and fields for this request ID and comment, status `완료`, non-empty text, written after the request.
   - none: leave it open.
   - two or more: `stopped` (`duplicate_results`), no reply, no report.
   - exactly one: look for an existing `PM 확인` reply. It is reused only when all four match: its parent is the request comment, its header request ID, its `요청 ID:` line, and its `결과 댓글 ID:` line equal this request and this result. A reply that names this request in its header but differs in any of them, or lacks a line, stops the entry (`confirmation_mismatch`): no new write, no report. With no such reply, write one (`요청 ID:` and `결과 댓글 ID:` lines included). If the write fails other than with 429, the entry is first saved as `stopped` (`confirm_write_unknown`), then the thread is read again with the same four checks; only a full match brings it back. It is never written twice. **Checkpoint 1:** save the reply ID and `report_pending`.
4. Also for each `report_pending` entry with no note (a run cut off after checkpoint 1): read the thread again; if it still has exactly the one saved result, report it in step 6, else stop it (`duplicate_results`, `result_changed`). The saved reply is kept, never written again.
5. If no entry was handled in steps 3 and 4 and at least one is still waiting for a result (the sequence rose but Linear does not show the result yet): finish the attempt as `no_result_yet` and stop. `processed` does not move, so `seen > processed` stays and the hook does not wake the same sequence again (a second try is AGE-34 or manual). Otherwise **checkpoint 2:** `processed = N`, attempt finished.
6. For each entry from steps 3 and 4: if `conversationRef` is missing or blank, nothing is sent anywhere and the entry stays `report_pending` with `no_conversation_ref`. Otherwise save `report_in_progress`, report once to `conversationRef`, then **checkpoint 3:** save `reported` with the report evidence. A failed report keeps `report_pending` with `report_failed`. An entry left at `report_in_progress` (the evidence save was lost) or `report_failed` is never resent automatically; a person checks the first conversation and resumes it (first test: manual).
7. A Linear failure, including 429 and 503, ends the run at once: `processed` unchanged, Retry-After kept in `linearRetryAt`.

Not covered: two runs for the same wake at the same time. The model assumes Muse runs one at a time; whether Muse's platform guarantees that is to be checked before the real test (F6).

Muse's confirmation reply reaches the relay as a webhook. It is recorded (`ignored`, `confirmation_reply`, with request and comment IDs) and never changes the sequence, so Muse does not wake itself.

## Mock tests (`test/age33-muse-hook.test.ts`)

| Part | Checks |
| --- | --- |
| A | `env.muse` config; stand-in switches; signal served in field-muse and 404 in the other field modes; field-muse end to end (request, stand-in send with no network call, result, sequence 0 -> 1, Muse reply recorded, sequence stays 1); stand-in off keeps the sequence; served reads counted per minute, 429s not |
| B | Signal answer parsing, Retry-After, every hook rule above |
| C | Run order and checkpoints, no second reply or report, two results, invalid results, expiry, Linear 429/503, report failure |
| E | Review fixes, each reproducing its failing condition: F1 no visible result (processed stays, no second wake, also in the stage 3 timeline), F2 four-ID check on existing and re-read confirmations, lost write answers, F3 a run cut off after checkpoint 1 and a report whose arrival is unknown, F4 a halted hook given a higher sequence, F5 missing or blank conversation reference |
| D | The stage 3 timeline against the real relay store with a simulated clock (below), a restart, a run that dies (no second wake, AGE-34), another client using up the limiter |

Stage 3 timeline in part D (local mock relay, recording sender):

| Window | Signal reads | Muse wakes | Linear reads | Linear writes | Reports |
| --- | --- | --- | --- | --- | --- |
| Setup: baseline, user request | 1 | 0 | 0 | 0 | 0 |
| 5 min idle | 5 | 0 | 0 | 0 | 0 |
| Result at +5:10, sequence 0 -> 1 | | | | | |
| Next 5 min | 5 | 1 | 1 | 1 (confirmation) | 1 |
| 5 min idle, same value | 5 | 0 | 0 | 0 | 0 |

The wake and the report both land within 5 minutes of the sequence step; `signal_reads` on the relay agrees (16 served reads, one per minute).

## Real test: what Muse must set up and check

The reference model says what to do; only Muse can say whether its platform can do it. Items marked unverified come from Muse's own earlier report or are not known.

| Muse sets up or checks | Status |
| --- | --- |
| A hook can poll an HTTPS URL every 60 s without AI and without credentials | Reported by Muse earlier, unverified in a real run |
| The hook can store its state (seen, baseline, attempt, retryAt) between ticks and across a VM restart | Unverified |
| The hook and the woken Muse can share the ledger without overwriting each other (separate records per writer, as above) | Unverified. If not possible, stop before the real test |
| The hook can read the status and `Retry-After` header and skip ticks | Unverified |
| A wake can carry only the sequence and reach the first conversation (not a new one) | Reported as possible, unverified |
| Muse can read the thread and write one reply under the request comment without an approval card | Unverified (approval cards are a stop condition) |
| Report evidence: the message in the first conversation, its time; push arrival recorded separately | Unverified; push arrival has no check |
| How to count AI runs and Linear reads during idle windows (hook logs, run records) | Muse to say what it can measure; otherwise record indirect evidence (no wake, no Linear call path in the hook) |

## Before the real test (each step needs its own approval)

Suggested order:

1. Review and merge this change.
2. Fix the test values: one test issue, request ID, question, expiry, and who writes the one result reply (a person on the shared account in the result format, or Grok through `env.grok` in a later, combined test).
3. Relay: deploy `env.muse` with the stand-in off (`npx wrangler deploy --env muse --dry-run`, then deploy), set `LINEAR_WEBHOOK_SECRET` and `RELAY_INTAKE_SCOPE` as Secrets, register the Linear webhook, check `GET /health` and `GET /v1/muse/signal` (`{"v":1,"seq":0}`).
4. Muse: create the hook disabled, dry-run it against the signal, then enable it; create the ledger entry for the approved request in the first conversation.
5. Relay: switch the stand-in on (`--var RELAY_DISPATCH:standin`), post the approved request comment, confirm `mock_sends` has one row and the request is `acknowledged`.
6. Run the timeline: 5 min idle, the one result reply, up to 5 min for Muse, 5 min idle.
7. Stop: disable the hook, switch the stand-in off, disable the Linear webhook, save evidence, then delete the hook and `npx wrangler delete --env muse`.

Evidence queries on the relay (read only, Durable Object data view):

```sql
SELECT minute, served FROM signal_reads ORDER BY minute;          -- one per minute expected
SELECT seq FROM result_signal;                                     -- 1 after the result
SELECT request_id, status, first_result_id, result_seq FROM intake_requests;
SELECT request_id, comment_id, received_at FROM intake_receipts
  WHERE reason = 'confirmation_reply';                             -- one row expected
SELECT COUNT(*) FROM mock_sends;                                   -- 1 (stand-in), no network call
```

Stop at once on: a wake in an idle window, a second wake, reply or report, a wrong thread, an approval card, or a sequence that goes down.

## Not covered here

- A second wake for an unfinished or failed attempt (AGE-34).
- The full mobile round trip with Grok (AGE-35).
- Report-only recovery beyond the manual first-test rule.
- A per-client rate limit for the public signal.
