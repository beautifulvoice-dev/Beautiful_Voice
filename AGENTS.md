# Beautiful Voice — AI 에이전트 공통 지침 (Codex 등)

이 저장소의 규칙 원본은 [`CLAUDE.md`](CLAUDE.md)다. Codex·GPT 등 다른 에이전트도 **CLAUDE.md의 "반드시 읽을 문서", "현재 단계", "절대 규칙", "작업 방식", "API 설계·검증과 Ponytail"을 그대로 따른다.** 이 파일은 차이만 적는다.

## 공통
- 답변·PR·커밋 설명은 한국어. 코드 식별자·명령어는 원문.
- 프로젝트 skill 원본은 `.claude/skills/`(contract-change, write-adr, story-to-issue, legacy-code-analysis, ssot-check). 해당 작업이면 그 SKILL.md 절차를 따른다.
- 설계는 사람이 결정하고 코드는 AI가 쓴다: 구현 전에 데이터·API·상태 전이·화면 흐름의 선택지를 추천·이유와 함께 내고 결정을 받는다.
- PR ≤400줄, PR을 2단 넘게 쌓지 않는다. 커밋은 파일을 지정해 추가한다.
- PR 템플릿 "AI 사용 범위"에 어떤 에이전트가 무엇을 했는지 적는다.

## Code Review Rules
Codex GitHub 코드 리뷰가 따르는 기준이다(사람 리뷰도 같은 관점을 쓴다).

- 리뷰 댓글은 **한국어**로 쓰고, 맨 앞에 등급을 붙인다: 🔴 필수(머지 전 반드시) / 🟡 제안 / ❔ 질문. 팀 양식의 요약은 게시된 Codex 코드 리뷰를 바탕으로 `.github/workflows/codex-review-summary.yml`이 갱신한다.
- 아래는 **P1(🔴)로 다룬다** — 공개 저장소의 1인 매장 CRM이라 데이터 사고로 바로 이어진다.
  - **매장 격리:** `withShop`(매장 트랜잭션) 밖 쿼리, `shop_id` 조건 빠진 쿼리, 다른 매장 ID를 참조할 수 있는 경로, 복합 FK·RLS를 우회하는 변경(CLAUDE.md 절대 규칙 5).
  - **쓰기 안전:** 쓰기 API에 `Idempotency-Key`/`idempotentWrite` 누락, 고칠 수 있는 행에 `version` 검사 누락, 예약·지갑 쓰기에서 `lockShopWrites` 누락(절대 규칙 4·6).
  - **AI 경계:** AI 출처 변경이 손 입력과 다른 경로로 DB를 쓰거나, 돈·사후·수시 문자를 승인 없이 실행하는 경로(절대 규칙 3, ADR-0002).
  - **개인정보·비밀값:** 로그·오류 메시지·테스트 픽스처에 이름·전화번호 등 실제 개인정보, 하드코딩된 키·토큰, `docs/product/source/`·`.private/` 내용 유출(절대 규칙 8·9).
  - **계약 불일치:** `packages/contracts`(OpenAPI·타입)와 서버 응답·웹 호출이 어긋남, 계약 변경을 쓰는 다른 모듈(웹·서버·앱 계약)을 같이 고치지 않음.
  - **마이그레이션:** 이미 머지된 마이그레이션 파일 수정, 새 칸의 `bv_app` 칸 단위 GRANT 누락, 기존 데이터를 조용히 바꾸는 이전.
  - **도메인 테스트 누락:** 예약·권한·멱등·상태 전이·지갑 규칙을 바꾸면서 테스트가 없음(절대 규칙 10).
- 시간은 UTC 저장·매장 시간대(Asia/Seoul) 표시가 어긋나는 곳은 🟡 이상으로 본다.
- 스타일·이름 취향만의 지적은 하지 않는다.

## 공개 저장소 주의
`docs/product/source/`(PM 원본)와 `.private/`(로컬 전용)의 내용을 커밋·PR·이슈·공개 문서에 옮기지 않는다.
