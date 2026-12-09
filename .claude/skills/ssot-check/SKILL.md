---
name: ssot-check
description: 기능 구현·수용 기준 확인 전 로컬 정본 명세(.private/bv-ssot/docs/ssot/)를 동기화하고, 명세 공백이나 정책 충돌 발견 시 PM 정본 저장소 GitHub 이슈(question 라벨) 1줄로 등록하는 절차.
---

# 정본 명세(SSOT) 동기화 및 질문 등록 절차

> `.private/`는 git 제외 폴더다. 정본 문서의 본문·비공개 내용을 이 공개 저장소(`Beautiful_Voice`)의 코드·주석·커밋·PR·이슈에 절대 복사하지 않는다.

1. **정본 최신화 (항상 `main` 읽기 전용):** `.private/bv-ssot`은 읽기 전용 체크아웃으로 유지한다(로컬 수정·브랜치 생성·커밋 금지). 작업 시작 전 `git -C .private/bv-ssot pull --ff-only origin main`을 실행한다. 폴더가 없으면 PM에게 정본 저장소 클론 명령을 요청한다. 동기화가 실패하거나 `main` 외 다른 브랜치가 열려 있으면 로컬 파일을 최신으로 간주하지 말고 `main`으로 맞춘 뒤 다시 당긴다. 확인할 수 없으면 정책에 의존하는 변경을 보류하고 미확인 범위를 알린다.
2. **변경 피드·모듈 명세 확인:** 전체 문서를 다 읽지 않고 아래 순서로 필요한 부분만 읽는다(요약만 볼 때는 `node .private/bv-ssot/scripts/ssot-digest.mjs` 실행).
   - 최신 변경·답변·지시(200자 이내): `.private/bv-ssot/docs/ssot/10-변경-피드.md` 최상단
   - 담당 모듈 상세 정본·수용 기준: `.private/bv-ssot/docs/ssot/detail/Mxx-*.md`
   - 결정 원장·변경 전후 이력(필요 시): `.private/bv-ssot/docs/ssot/02-정본-기획안.md`, `.private/bv-ssot/docs/ssot/changes/`
   - 디자인 토큰·색·글자·곡률 값만 필요할 때: `.private/bv-ssot/docs/developer-handoff/` (구 `rev.3.1` 본문·시안은 `docs/legacy/`로 이관되었으므로 참조하지 않는다)
3. **정책 공백 발견 시 중단 및 GitHub 이슈 1줄 등록(Stop Rule):**
   - 데이터 스키마·API 세부 모양·내부 아키텍처는 질문하지 않고 개발팀 규칙대로 정한다.
   - 돈(지갑·차감), 문자 발송 조건·문구, 개인정보·보관 기한, 원장 화면 동작에서 명세 공백이나 문서 간 충돌을 만나면 임의로 `ASSUMPTION:` 구현하지 않고 멈춘다.
   - `02-정본-기획안.md`의 결정 표와 `11-질문과-답변.md`의 완료 기록, 그리고 PM 정본 저장소의 열린 `question` 이슈에 중복이 없는지 확인한다.
   - 새 질문이면 `.private/bv-ssot`을 수정하거나 PR을 열지 말고, PM 정본 저장소에 `question` 라벨의 GitHub 이슈 1줄(제목 `[Mxx] 질문 한 줄`, 본문 맥락 1~2줄 + `A(권장)` / `B` 선택지)로 등록한다(구체 명령은 `.private/bv-ssot/docs/ssot/12-개발팀-연동-가이드.md` 참조). PM이 답변·반영 뒤 이슈에 `D-번호`와 200자 요약을 남기고 닫으면 GitHub 알림으로 자동 통지된다.
