---
name: ssot-check
description: 기능 구현·수용 기준 확인 전 로컬 정본 명세(.private/bv-ssot/docs/ssot/)를 동기화하고, 명세 공백이나 정책 충돌 발견 시 질문 큐(11-질문과-답변.md) 형식으로 올리는 절차.
---

# 정본 명세(SSOT) 동기화 및 질문 등록 절차

> `.private/`는 git 제외 폴더다. 정본 문서의 본문·비공개 내용을 이 공개 저장소(`Beautiful_Voice`)의 코드·주석·커밋·PR·이슈에 절대 복사하지 않는다.

1. **정본 최신화:** 작업 시작 전 `.private/bv-ssot` 폴더가 있으면 `git -C .private/bv-ssot pull --ff-only`를 실행한다. 폴더가 없으면 사용자에게 Slack 기획 공지의 1줄 클론 명령을 먼저 실행해 달라고 요청한다.
2. **변경 피드·모듈 명세 확인:** 전체 문서를 다 읽지 않고 아래 순서로 필요한 부분만 읽는다(요약만 볼 때는 `node .private/bv-ssot/scripts/ssot-digest.mjs` 실행).
   - 최신 변경·답변·지시(200자 이내): `.private/bv-ssot/docs/ssot/10-변경-피드.md` 최상단
   - 담당 모듈 상세 정본·수용 기준: `.private/bv-ssot/docs/ssot/detail/Mxx-*.md`
   - 결정 원장·변경 전후 이력(필요 시): `.private/bv-ssot/docs/ssot/02-정본-기획안.md`, `.private/bv-ssot/docs/ssot/changes/`
3. **정책 공백 발견 시 중단 및 질문 큐 등록(Stop Rule):**
   - 데이터 스키마·API 세부 모양·내부 아키텍처는 질문하지 않고 개발팀 규칙대로 정한다.
   - 돈(지갑·차감), 문자 발송 조건·문구, 개인정보·보관 기한, 원장 화면 동작에서 명세 공백이나 문서 간 충돌을 만나면 임의로 `ASSUMPTION:` 구현하지 않고 멈춘다.
   - 먼저 `02-정본-기획안.md` 결정 표와 `11-질문과-답변.md` 완료 기록에 이미 답이 있는지 확인하고, 없으면 `.private/bv-ssot/docs/ssot/11-질문과-답변.md` 상단 대기함 형식(`[긴급도 | 모듈] Q-번호` + 1줄 질문 + 2줄 맥락 + 선택지 `A 권장 / B`)으로 초안을 작성해 사용자 확인 후 정본 저장소에 반영한다.
