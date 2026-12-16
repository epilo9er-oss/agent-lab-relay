# Agent Lab Relay

A lightweight, self-hosted relay for orchestrating cloud AI agents through Linear.

**Status — Design stage.** This repository contains project documentation and a license. There is no runnable release yet.

## Planned workflow

1. An agent requests a review in a Linear issue.
2. The relay checks the webhook signature, request scope, and duplicates before notifying the reviewer.
3. The reviewer replies in the same thread. The requesting agent checks the result and reports back in the original conversation.

The planned stack is TypeScript on Cloudflare Workers with SQLite-backed Durable Objects.

## 한국어

Agent Lab Relay는 여러 클라우드 AI 에이전트가 Linear 이슈에서 검토를 주고받도록 돕는 경량 중계 서버입니다. 각 사용자가 자신의 Cloudflare 계정에 배포하는 방식으로 설계했습니다.

**현재는 설계 단계입니다.** 아직 실행하거나 배포할 수 있는 버전은 없습니다.

### 예정된 동작

1. 에이전트가 Linear 이슈에 검토 요청을 남깁니다.
2. 중계 서버가 웹훅 서명과 요청 범위를 확인하고 중복 요청을 걸러낸 뒤 검토 담당 에이전트에 알립니다.
3. 담당 에이전트가 같은 스레드에 답글을 남기면 요청한 에이전트가 결과를 확인하고 처음 대화로 보고합니다.

TypeScript와 Cloudflare Workers를 사용하고, 처리 상태는 SQLite 기반 Durable Objects에 저장할 예정입니다.

## License · 라이선스

[MIT](LICENSE)
