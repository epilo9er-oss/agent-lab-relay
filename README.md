# Agent Lab Relay

A lightweight, self-hosted relay for orchestrating cloud AI agents through Linear.

**Status — Local mock stage.** The repository contains a minimal Worker and a SQLite-backed Durable Object that run entirely on your machine. It is not ready to deploy, and it makes no real outbound requests.

## Planned workflow

1. An agent requests a review in a Linear issue.
2. The relay checks the webhook signature, request scope, and duplicates before notifying the reviewer.
3. The reviewer replies in the same thread. The requesting agent checks the result and reports back in the original conversation.

The planned stack is TypeScript on Cloudflare Workers with SQLite-backed Durable Objects.

## Run the local mock

No Cloudflare account, login, or secret is needed.

**Node.js:** `^22.19.0 || ^24.0.0 || >=26.0.0` (also in `package.json` `engines`). `.nvmrc` selects Node 24.

- Tested with Node.js 22.23.5 on Linux.
- The range comes from dependency declarations, not from testing each version: Wrangler and Miniflare require `>=22.19.0`, and Vitest 5 requires `^22.12.0 || ^24.0.0 || >=26.0.0`.

```sh
git clone https://github.com/epilo9er-oss/agent-lab-relay.git
cd agent-lab-relay
npm ci

npm run check   # type check and tests
npm run dev     # local server on http://127.0.0.1:8787
```

In a second terminal, try the mock routes with synthetic data:

```sh
curl http://127.0.0.1:8787/health
curl -X POST http://127.0.0.1:8787/mock/events \
  -H 'content-type: application/json' \
  -d '{"id":"evt-demo-1","kind":"review.requested","payload":{"issue":"DEMO-1"}}'
curl http://127.0.0.1:8787/mock/events
curl -X POST http://127.0.0.1:8787/mock/notify   # 503: outbound sending is blocked
```

Sending the same event id twice returns `"duplicate": true`.

**Stop the server** with `Ctrl+C` in the terminal running `npm run dev`. To confirm nothing is left running:

```sh
pgrep -af "wrangler|workerd" || echo "nothing running"
```

Local Durable Object data lives in `.wrangler/` (git-ignored). Delete that folder to start from an empty store.

### Linear webhook intake (mock)

`POST /v1/linear/events` checks a Linear `Comment.create` webhook against one pre-registered review request. In local mock mode it uses the synthetic scope in `src/linear/mock-fixture.ts` (fake secret, fake IDs); in any other mode the route returns 404.

| Check | Result |
| --- | --- |
| Body over 64 KiB, counted on the bytes read (a missing or wrong `Content-Length` does not change this) | 413, nothing saved or sent |
| Body stream fails partway through reading | 400 `unreadable_body`, nothing saved or sent |
| HMAC-SHA256 of the raw body does not match `Linear-Signature` | 401 |
| Body is not JSON, `webhookTimestamp` is missing, or `Linear-Delivery` is missing | 400 |
| `webhookTimestamp` is more than 60,000 ms from now (checked on every delivery) | 401 |
| Other source, workspace, issue, event type, edit, delete, reply that is not a review result, general comment, unknown or expired request | 200 `ignored` |
| A required value is missing or the comment does not match the registered text | 200 `held` |
| First matching top-level comment | 200 `accepted`: pending request and dispatch reservation saved together |
| The same comment again, under any delivery ID | 200 `duplicate`, nothing new dispatched |
| Saving fails or takes longer than 4 s | 503 |

The request comment must equal the registered text exactly after only CRLF is turned into LF:

```text
[Agent Lab | review_request | R-0000-0001]
target=Grok
question=<the approved one-line question>
```

[docs/linear-intake.md](docs/linear-intake.md) explains the body-size limit and lists every field of the internal event an accepted delivery becomes.

### Send step and review results (mock)

Receiving a request never sends it. The Durable Object alarm sends due requests from their saved reservations, and only the run whose conditional update moves a request from `pending` to `sending` may send it. That update commits before the send starts. In local mock mode (`RELAY_DISPATCH=mock` in `wrangler.jsonc`) requests go through the Grok Bot adapter with a synthetic connection, and the HTTP request is recorded in SQLite instead of being made; tests run with sending off and drive it explicitly.

A send that fails, loses its answer, or gets no valid result within 10 minutes becomes `needs_check` and is never sent again automatically. A reply under the request comment whose first line is a review result header is checked against the saved request; the first valid result is stored together with a +1 on the result sequence, a repeat is ignored, and a second different result holds the request without changing the sequence.

[docs/dispatch.md](docs/dispatch.md) has the state table, the SQL of the send right, and the result rules.

### Grok sender and Muse signal (mock)

The Grok adapter sends only the v1 `review_request` references (request, issue, comment, root, expiry) to a fixed URL with a Bearer key kept as a Workers Secret. HTTP 200 is recorded as accepted, not done; a refusal or rate limit is held; a lost answer needs a check. `GET /v1/muse/signal` returns only `{"v":1,"seq":N}` with `Cache-Control: no-store` and limits excessive reads. Muse's confirmation reply uses its own first line and never changes the sequence. Details: [docs/bots-and-signal.md](docs/bots-and-signal.md).

### Field-observe test environment

`wrangler.jsonc` has three deployable environments. `test` has `RELAY_MODE=field-observe` and `RELAY_DISPATCH=off`. It checks real Linear deliveries against a scope and signing secret kept in Workers Secrets, answers 503 if either is missing or invalid, keeps the mock routes and the Muse sequence at 404, sends nothing, and records metadata per delivery. It never stores a whole comment; for the registered request comment on the approved issue that differs from the registration, it keeps up to 7 code points of the expected and received text around the first difference. Signed, in-scope deliveries refused as stale get a record of IDs and times only. The top level stays the local mock with no public address. Details: [docs/field-observe.md](docs/field-observe.md).

The second, `grok`, runs `RELAY_MODE=field-grok` for the Grok-only send test: the same intake, plus one call to Grok Bot's routine webhook per approved request, never repeated. It sends only when `RELAY_DISPATCH` is `grok` (it is `off` in the config) and the intake scope and the Grok URL and key Secrets are all valid; the Muse sequence stays 404. Details, stop order and Grok-side setup: [docs/grok-dispatch.md](docs/grok-dispatch.md).

The third, `muse`, runs `RELAY_MODE=field-muse` for the Muse-only test: the same intake, plus `GET /v1/muse/signal`, and no bot call. Its send step is at most a no-network stand-in (on only when `RELAY_DISPATCH` is `standin` and the intake Secrets are valid), so one approved result can raise the sequence once. Served signal reads are counted per minute. The rules for Muse's hook and ledger, as a tested reference model, and the real-test steps: [docs/muse-hook.md](docs/muse-hook.md).

### Offline runs

`npm run dev` starts Wrangler through `scripts/dev.mjs`, which always sets:

| Variable | Effect |
| --- | --- |
| `CLOUDFLARE_CF_FETCH_ENABLED=false` | Uses built-in `request.cf` data instead of downloading it from Cloudflare |
| `WRANGLER_SEND_METRICS=false` | Sends no usage metrics (`wrangler.jsonc` also sets `send_metrics: false`) |
| `WRANGLER_HIDE_BANNER=true` | Hides the startup banner |

After `npm ci`, the mock needs no network access. Running `wrangler dev` directly, without the wrapper, may still try to reach Cloudflare. Tests never reach the network: any outbound request from the Workers runtime is recorded and fails the test.

### What is in the mock

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Worker routes: `/health`, `/v1/linear/events`, `/v1/muse/signal`, `/mock/events`, `/mock/notify` |
| `src/bots/` | Bot connections by target label, the Grok Bot adapter and its synthetic mock connection, the field-muse switches, and the reference model of Muse's hook and run (`muse-hook.ts`, `muse-run.ts`, not run by the Worker) |
| `src/muse-signal.ts` | `GET /v1/muse/signal`: the public sequence (`v`, `seq` only) |
| `src/relay-store.ts` | `RelayStore` Durable Object: SQLite `events` table, the intake's requests, dispatch reservations and receipts, the send step (alarm, send right, attempts), results and the result sequence |
| `src/dispatch.ts` | Bot-independent send types: the reference passed to a sender, send outcomes, request states |
| `src/linear/` | Webhook intake: body-size limit, signature check, scope filter, internal event format, review result and PM confirmation parsing, approved-request config, mock fixture |
| `src/outbound.ts` | The only place outbound requests may go through; it blocks every request |
| `test/setup.ts` | Fails any test that tried a real network request (attempts are recorded by the miniflare outbound service in `vitest.config.ts`) |
| `scripts/dev.mjs` | Cross-platform `npm run dev` wrapper that turns off Wrangler's own outbound requests |
| `wrangler.jsonc` | Local-only config: Durable Object binding and `new_sqlite_classes` migration, no account id |
| `.dev.vars.example` | Example local variables with fake values only |

`worker-configuration.d.ts` is generated by `npx wrangler types --include-runtime=false`. Rerun it after changing `wrangler.jsonc`.

## 한국어

Agent Lab Relay는 여러 클라우드 AI 에이전트가 Linear 이슈에서 검토를 주고받도록 돕는 경량 중계 서버입니다. 각 사용자가 자신의 Cloudflare 계정에 배포하는 방식으로 설계했습니다.

**현재는 로컬 모의 환경 단계입니다.** Cloudflare 계정이나 비밀 값 없이 내 컴퓨터에서만 실행되며, 외부로 나가는 요청은 모두 차단됩니다. 아직 배포할 수 있는 버전은 아닙니다.

### 예정된 동작

1. 에이전트가 Linear 이슈에 검토 요청을 남깁니다.
2. 중계 서버가 웹훅 서명과 요청 범위를 확인하고 중복 요청을 걸러낸 뒤 검토 담당 에이전트에 알립니다.
3. 담당 에이전트가 같은 스레드에 답글을 남기면 요청한 에이전트가 결과를 확인하고 처음 대화로 보고합니다.

TypeScript와 Cloudflare Workers를 사용하고, 처리 상태는 SQLite 기반 Durable Objects에 저장할 예정입니다.

### 로컬 모의 환경 실행

**Node.js:** `^22.19.0 || ^24.0.0 || >=26.0.0` (`package.json`의 `engines`와 같습니다). `.nvmrc`는 Node 24를 지정합니다.

- 실제로 테스트한 버전은 Linux의 Node.js 22.23.5입니다.
- 이 범위는 버전별로 테스트한 결과가 아니라 의존성 선언에서 가져왔습니다. Wrangler와 Miniflare는 `>=22.19.0`, Vitest 5는 `^22.12.0 || ^24.0.0 || >=26.0.0`을 요구합니다.

```sh
npm ci
npm run check   # 타입 검사와 테스트
npm run dev     # http://127.0.0.1:8787 에서 로컬 서버 실행
```

위의 영어 섹션에 있는 `curl` 명령으로 합성 데이터를 저장하고 조회할 수 있습니다. 서버는 `npm run dev`를 실행한 터미널에서 `Ctrl+C`로 종료하고, `pgrep -af "wrangler|workerd"`로 남은 프로세스가 없는지 확인합니다. 로컬 데이터는 git에서 제외된 `.wrangler/` 폴더에 저장됩니다.

### Linear 웹훅 수신 (모의)

`POST /v1/linear/events`는 Linear의 `Comment.create` 웹훅을 사전 등록한 검토 요청 한 건과 대조합니다. 원문 바이트 서명이 틀리거나 `webhookTimestamp`가 60,000ms를 넘게 차이 나면 401, 형식 오류는 400, 범위 밖 이벤트는 200으로 무시하거나 보류합니다. 처음 일치한 최상위 댓글만 발송 대기와 예약으로 저장하며, 저장에 실패하면 503을 반환합니다. 본문이 64KiB를 넘으면 실제로 읽은 바이트 수를 기준으로 413을 반환하고, 본문을 읽는 도중 스트림 오류가 나면 400을 반환합니다. 두 경우 모두 아무것도 저장하거나 발송하지 않습니다. 상한 근거와 내부 이벤트 필드는 [docs/linear-intake.md](docs/linear-intake.md)에 있습니다. 로컬 모의 모드에서만 동작하고 실제 발송은 하지 않습니다. 자세한 표는 위의 영어 섹션을 참고하세요.

### 발송 단계와 검토 결과 (모의)

요청을 받는 것만으로는 발송하지 않습니다. Durable Object 알람이 저장된 예약을 기준으로 발송하며, 조건부 갱신으로 `pending`을 `sending`으로 바꾼 실행만 발송권을 얻습니다. 이 갱신은 발송 전에 커밋됩니다. 로컬 모의 모드의 발송기는 SQLite에 기록만 하는 내부 모의 발송기이며 네트워크를 쓰지 않습니다. 발송 실패, 응답 유실, 10분 안에 유효한 결과가 없는 경우는 `needs_check`로 남기고 자동 재발송하지 않습니다. 원댓글 아래의 결과 답글은 저장된 요청과 대조하며, 최초 유효 결과 ID와 순번 +1을 한 트랜잭션으로 저장합니다. 같은 결과의 재전달은 무시하고, 다른 결과가 또 오면 순번을 바꾸지 않고 보류합니다. 자세한 내용은 [docs/dispatch.md](docs/dispatch.md)에 있습니다.

### Grok 발송과 Muse 순번 (모의)

Grok 어댑터는 v1 `review_request`의 요청·이슈·원댓글·루트·만료 참조만 고정 URL로 보내며, Bearer 키는 Workers Secret으로 분리합니다. HTTP 200은 완료가 아니라 접수로 기록하고, 거절과 한도 초과는 보류, 응답 유실은 확인 필요로 남깁니다. 로컬 모의 모드에서는 HTTP 요청을 실제로 보내지 않고 SQLite에 기록만 합니다. `GET /v1/muse/signal`은 `{"v":1,"seq":N}`만 `Cache-Control: no-store`로 반환하고 과도한 조회를 제한합니다. Muse의 확인 답글은 별도 첫 줄(`PM 확인`)을 써서 순번을 바꾸지 않습니다. 자세한 내용은 [docs/bots-and-signal.md](docs/bots-and-signal.md)에 있습니다.

### 관측 전용 시험 환경

`wrangler.jsonc`에서 배포할 수 있는 환경은 세 개입니다. `test`는 `RELAY_MODE=field-observe`, `RELAY_DISPATCH=off`입니다. 실제 Linear 전달을 Workers Secret의 범위와 서명 비밀값으로 검증하고, 둘 중 하나라도 없거나 잘못되면 503으로 거절합니다. 모의 경로와 Muse 순번은 404로 두고, 아무것도 발송하지 않으며, 전달마다 메타데이터를 기록합니다. 댓글 본문 전체는 저장하지 않습니다. 다만 승인된 이슈의 등록 요청 댓글이 등록 내용과 다르면 첫 차이 위치 앞뒤로 기대값과 실제값을 각각 최대 7개 코드 포인트씩 남깁니다. 서명은 맞지만 시각이 지나 거절된 범위 내 전달은 ID와 시각만 기록합니다. 최상위 설정은 공개 주소가 없는 로컬 모의 환경으로 유지합니다. 자세한 내용은 [docs/field-observe.md](docs/field-observe.md)에 있습니다.

두 번째 환경 `grok`은 Grok 단독 발송 시험용 `RELAY_MODE=field-grok`입니다. 수신 검사는 같고, 승인된 요청마다 Grok Bot 루틴 Webhook을 한 번만 호출하며 다시 보내지 않습니다. `RELAY_DISPATCH`가 `grok`이고(설정값은 `off`) 수신 범위와 Grok URL·키 Secret이 모두 유효할 때만 발송합니다. Muse 순번은 404로 둡니다. 자세한 내용과 중지 순서, Grok 쪽 설정은 [docs/grok-dispatch.md](docs/grok-dispatch.md)에 있습니다.

세 번째 환경 `muse`는 Muse 단독 시험용 `RELAY_MODE=field-muse`입니다. 수신 검사는 같고 `GET /v1/muse/signal`을 제공하며 봇은 호출하지 않습니다. 발송 단계는 네트워크를 쓰지 않는 대체 발송뿐이고, `RELAY_DISPATCH`가 `standin`이고 수신 Secret이 유효할 때만 켜져 승인된 결과 한 건으로 순번을 한 번 올릴 수 있습니다. 순번 조회는 분 단위로 따로 집계합니다. Muse Hook과 장부 규칙의 참조 모델과 실제 시험 절차는 [docs/muse-hook.md](docs/muse-hook.md)에 있습니다.

### 오프라인 실행

`npm run dev`는 `scripts/dev.mjs`를 통해 Wrangler를 실행하며, 항상 다음 값을 설정합니다.

- `CLOUDFLARE_CF_FETCH_ENABLED=false`: `request.cf` 데이터를 Cloudflare에서 내려받지 않고 내장 값을 사용합니다.
- `WRANGLER_SEND_METRICS=false`: 사용 통계를 보내지 않습니다 (`wrangler.jsonc`에도 `send_metrics: false`가 있습니다).
- `WRANGLER_HIDE_BANNER=true`: 시작 배너를 숨깁니다.

`npm ci` 이후에는 네트워크 없이 실행됩니다. 래퍼 없이 `wrangler dev`를 직접 실행하면 Cloudflare에 접속을 시도할 수 있습니다. 테스트 중 Workers 런타임에서 외부로 나가는 요청은 모두 기록되고 해당 테스트를 실패시킵니다.

## License · 라이선스

[MIT](LICENSE)
