# API 설계 규칙

새 API를 만들거나 고칠 때 이 문서를 먼저 본다. AI에게 API 작업을 시킬 때는 맨 아래 확인 목록을 프롬프트에 붙인다.

- 상태: 초안 (2026-12-06, 해나 / 12-07 #172 "API 설계·검증" 절의 R3·R4·R8 내용 합침). 🟡 항목은 주드 확인 뒤 ✅로 바꾼다.
- 표시: ✅ 지금 코드에서 쓰는 규칙 · 🟡 멘토 피드백(11/24·12/03)에서 온 규칙, 팀 합의 필요
- 관련: [02-architecture §4](../kickoff/02-architecture.md), [ADR-0003 매장 격리](../adr/0003-tenant-isolation-forced-rls.md), [ADR-0009 세션 매장](../adr/0009-shop-scope-from-session-token.md), `contract-change` 스킬, `CLAUDE.md` 절대 규칙 4~8

## R1. 주소는 리소스를 드러낸다

- 주소는 **복수 명사**다: `/api/customers`, `/api/menus`. 동사를 쓰지 않는다. ✅
- 깊이는 **모음 / 하나 / 하위 모음**, 2단계까지가 기본이다: `/api/customers/{customerId}/notes`. 하위 리소스는 부모 없이 뜻이 없을 때만 둔다. ✅
  - 3단계는 부모 둘이 다 있어야 뜻이 정해질 때만 쓰고, 설계 문서에 이유를 한 줄 적는다. 예: `/api/customers/{customerId}/wallet/entries`.
  - 더 깊어지면 하위 리소스를 최상위로 올리고 부모 ID는 쿼리로 받는다: `/api/wallet-entries?customerId=…`.
- **주소에 `shopId`를 넣지 않는다.** 1계정 = 1매장이라 서버가 세션(웹 쿠키, 앱 Bearer)에서 매장을 정한다. ✅ 옛 `/api/shops/{shopId}/…` 별칭은 2026-12-07에 지웠다(ADR-0009).

## R2. 동작마다 주소를 만들지 않는다 🟡

| 하고 싶은 일 | 쓰는 방식 | 피할 방식 |
|---|---|---|
| 만들기 | `POST /api/customers` | `POST /api/customers/create` |
| 목록·검색 | `GET /api/customers?q=…` | `POST /api/customers/search` |
| 하나 읽기 | `GET /api/customers/{id}` | |
| 상태·칸 바꾸기 | `PATCH /api/customers/{id}` `{ smsOptOut: true }` | `PUT /api/customers/{id}/sms-opt-out` |
| 지우기 | `DELETE /api/closures/{id}` | `POST /api/closures/{id}/delete` |

동작 주소는 아래 경우에만 허용하고, 설계 문서에 이유를 한 줄 적는다.
- 저장하지 않는 계산: CSV 미리 보기, 예약 겹침 미리 보기
- 여러 리소스를 한 번에 바꾸는 일: 완료 카드 일괄 처리
- 따로 감사 기록이나 확인 절차가 꼭 필요한 변경

이미 있는 동작 주소(`same-name-check` 등)는 당장 고치지 않고 정리 목록으로 둔다.
- `active`·`sms-opt-out`은 2026-12-07에 고객 `PATCH`의 칸(`{ active }`, `{ smsOptOut }`)으로 옮겼다. 옛 `PUT` 두 주소는 `deprecated`로 남기고, 앱이 쓰지 않는 것을 확인한 뒤 지운다.

## R3. 조회는 리소스별로 나눈다 🟡

- 한 GET이 여러 리소스를 한꺼번에 돌려주지 않는다. 하나가 느리거나 실패하면 화면 전체가 멈추기 때문이다. 화면은 필요한 리소스만 따로 부른다(캘린더 #161·#162에서 적용).
- 나눠 둔 조회는 여러 화면이 같이 쓴다. 예: 예약 폼과 설정 화면이 같은 `GET /api/menus`를 쓴다.
- 화면은 로딩·오류·재시도를 리소스별로 다룬다. 하나가 실패해도 나머지는 보여 주고, 실패한 것만 다시 부른다.
- **읽지 못한 예약 구간은 빈 시간으로 보이지 않는다.** 예약 조회가 실패한 칸을 비워 두면 원장님이 예약이 없다고 보고 겹치게 잡을 수 있다.
- 여러 리소스를 한꺼번에 주던 옛 집계 주소는, 그 주소를 부르는 화면이 모두 나눈 조회로 옮긴 뒤에 지운다.
- 쓰기는 억지로 나누지 않는다. 함께 반영돼야 맞는 일(예약 + `warnings`, 예약·차감·문자 대기 등록)은 한 도메인 쓰기 함수와 한 트랜잭션으로 둔다.

## R4. 응답 모양은 하나다

- 성공: `{ success: true, data: …, error: null }` / 실패: `{ success: false, data: null, error: { code, message, details } }` 🟡
  - 전환 중인 경로(두 표현을 다 지원하는 경로)는 요청의 `Accept`에 `application/vnd.beautifulvoice.envelope+json`이 있을 때만 이 모양으로 낸다. 없으면 옛 모양 그대로다. ✅
  - 처음부터 공통 응답만 쓰는 경로도 있다(예: 예약 목록, 고객 지갑 조회). 이 경로는 `Accept`와 상관없이 늘 공통 응답이다. OpenAPI 해당 메서드에 어느 쪽인지 적는다. ✅
  - 서버는 핸들러에 `@JsonRepresentation(shape)`를 붙인다. 목록은 `pageData('customers')`를 쓴다. 웹은 `http` 호출에 `envelope` 옵션을 붙인다. ✅
  - 라우팅 전에 본문 파서가 거절하는 400·413도 같은 모양이 되도록, 옮긴 쓰기 경로를 `api-exception.filter.ts`의 `NEGOTIATED_JSON_INPUTS`에 **메서드와 경로를 짝지어** 더한다. ✅
- `data` 안 이름은 리소스 이름이다. 하나면 단수(`customer`), 목록이면 복수(`customers`)다. `items`는 쓰지 않는다. 🟡
  - 단수·복수가 같은 낱말은 둘 다 그 이름이다: 담당자는 목록·하나 모두 `staff`(목록은 배열, 하나는 객체). 고객마다 하나뿐인 하위 리소스도 감싼다: `data: { wallet: { prepaidBalance, passes } }`.
  - 이미 쓰는 응답의 키를 바꿀 때는 두 단계로 나눈다. 1단계는 서버가 옛 키와 새 키를 함께 주고, 웹은 두 모양을 다 읽는다. 2단계는 웹 배포 뒤에 옛 키를 뺀다. 이렇게 하면 배포 순서나 열어 둔 탭과 상관없이 깨지지 않는다. 지금 1단계인 곳: 담당자 하나의 `staffMember`, 고객 지갑의 `data.prepaidBalance`·`data.passes`.
- 목록 커서는 목록 옆에 둔다: `data: { customers: [...], nextCursor }`. ✅
- HTTP 상태 코드는 감싸도 그대로다(201 만들기, 204 지우기는 본문 없음, 4xx·5xx 실패). ✅
- 응답에는 요청한 쪽이 모르는 값만 넣는다. 주소에 이미 있는 ID는 다시 넣지 않는다. 🟡
  - 칸을 지우기 전에 웹·앱·테스트에서 그 칸을 읽는 곳을 찾고, 요청이나 화면 상태에서 같은 값을 얻을 수 있는지 확인한다.
  - 항목 `id`, `version`, `nextCursor`처럼 동작에 쓰이는 값은 지우지 않는다.
- 옛 모양과 옛 주소는 **따로** 지운다. 옛 주소도 공통 응답 `Accept`를 받으므로, 응답 모양을 바꾼 것과 주소를 옮긴 것은 별개다. 🟡
  - 옛 모양(기본값 전환): 그 경로를 부르는 웹·앱 호출이 모두 공통 응답 `Accept`를 보내면 공통 응답을 기본값으로 바꾼다.
  - 옛 주소 별칭(`/api/shops/{shopId}/…`) 제거: 주소마다 쓰는 곳(웹 화면, 앱, 테스트)이 모두 세션 주소로 옮겼는지 확인한 뒤 지운다. CRM 별칭은 2026-12-07에 모두 지웠다.

## R5. 오류는 고정 형식, 고정 순서

형식은 늘 `{ code, message, details }`다. ✅
- `code`: 화면이 분기에 쓰는 고정 영문 대문자
- `message`: **원장님께 그대로 보여 줄 한국어 안내 문구.** 이름·전화번호·전사문 같은 개인정보는 넣지 않는다.
- `details`: 칸별 오류(`fields`), 현재 버전(`currentVersion`) 같은 추가 정보

| 상황 | 상태 | code |
|---|---|---|
| 로그인 안 함 | 401 | `UNAUTHENTICATED` |
| 형식이 틀림 (멱등 키·커서·limit·깨진 JSON) | 400 | `INVALID_IDEMPOTENCY_KEY`, `INVALID_CURSOR`, `INVALID_LIMIT`, `BAD_REQUEST` |
| 없거나 다른 매장 것 | 404 | `NOT_FOUND` (일부 리소스는 `APPOINTMENT_NOT_FOUND`·`TEMPLATE_NOT_FOUND`처럼 이름을 붙인다) |
| 입력 규칙 위반 | 422 | `VALIDATION_FAILED` (`details.fields`) |
| 같은 멱등 키를 **다른** 요청에 다시 씀 | 422 | `IDEMPOTENCY_KEY_REUSED` |
| 버전 충돌 | 409 | `VERSION_CONFLICT` (`details.currentVersion`) |
| 이미 있음·바뀔 게 없음 | 409 | `PHONE_IN_USE`, `NO_CHANGE` 등 |
| 요청이 너무 큼 | 413 | `PAYLOAD_TOO_LARGE` |

- **다른 매장 리소스와 없는 리소스는 똑같이 404**다(ADR-0009, 12/06 Accepted). 남의 ID가 있다는 단서를 주지 않고, 강제 RLS 밖에서 다시 조회할 필요도 없다. 로그인했지만 역할·동의가 없으면 403이다. ✅
- **422 멱등 키 재사용과 409 버전 충돌은 다르게 다룬다.**
  - `IDEMPOTENCY_KEY_REUSED`는 같은 키에 다른 본문을 보냈다는 뜻이다. 첫 요청이 이미 저장됐을 수 있다(저장 뒤 응답만 잃은 경우).
    - 화면은 **새 키로 자동 재전송하지 않는다.** 자동으로 새 키를 쓰면 같은 결제·기록이 두 번 남을 수 있다.
    - 먼저 목록이나 상세를 다시 불러와 첫 요청이 저장됐는지 확인한다.
    - 저장되지 않았거나, 원장님이 별도 거래·기록을 원한다고 고를 때만 새 키로 처음부터 보낸다. 돈이 오가는 쓰기는 특히 이 순서를 지킨다.
  - `VERSION_CONFLICT`는 정상적인 경쟁이다. 다른 기기나 AI가 먼저 고쳤다는 뜻이라, 화면은 최신 값을 다시 불러와 원장님이 다시 고르게 한다.
  - 같은 키로 같은 요청을 다시 보내는 것은 오류가 아니다. 처음 결과를 그대로 돌려주고 `Idempotent-Replayed: true`를 붙인다.
- 검사 순서 기본값: **로그인 → 멱등 키 형식 → 내 매장 리소스인지 → 입력 규칙 → 버전.** 문제가 여럿이어도 늘 같은 오류 하나가 나온다. ✅
  - 본문 파서의 400·413은 라우팅 전이라 항상 가장 먼저 나온다.
  - 리소스를 잠근 뒤에만 알 수 있는 검사(예: `version` 확인 뒤 `NO_CHANGE`)처럼 순서가 다르면 OpenAPI 해당 메서드 설명에 적는다.
- 5xx는 내부 메시지를 숨기고 공통 안내 문구로 바꾼다. 로그에도 오류 이름만 남긴다. ✅
- 공통 부품의 문구(`INVALID_LIMIT`, `INVALID_CURSOR`, `INVALID_IDEMPOTENCY_KEY` 등)와 없는 주소 404·500도 한국어 안내 문구다. ✅

## R6. 쓰기 안전

- 모든 쓰기(POST·PUT·PATCH·DELETE)는 `Idempotency-Key` 헤더를 받고 `idempotentWrite`를 거친다. CRM 쓰기는 키가 필수다(없으면 400). ✅
  - 같은 요청인지는 메서드 + 경로 + 쿼리 + 본문으로 가른다.
- 고칠 수 있는 리소스는 `version`을 받아 동시 수정을 막는다(409). ✅
- 매장 격리는 서버 가드 + 강제 RLS + 복합 FK가 지킨다. 본문·주소로 들어온 ID가 세션 매장 소속인지 서버가 늘 다시 확인한다. shop 조건이 빠진 쿼리는 버그다. ✅
- 예약 겹침·영업시간은 서버가 매장 쓰기 잠금 안에서 판정한다. 웹 손 저장은 `warnings`와 함께 저장한다. ✅
- 시각은 UTC로 저장하고 ISO-8601로 주고받는다. '내일' 같은 해석은 매장 시간대로 한다. ✅
- 삭제가 없는 데이터에 `deleted_at`을 만들지 않는다. 숨김은 `active`로 한다. ✅

## R7. 목록

- 커서 방식(keyset)이다. 커서는 마지막 항목의 (정렬값, id)를 base64url로 담는다. ✅
- `limit` 기본 20, 최대 100. 범위를 벗어나면 400 `INVALID_LIMIT`, 깨진 커서는 400 `INVALID_CURSOR`. ✅
- 다음 쪽이 없으면 `nextCursor: null`. ✅

## R8. 개발 순서 🟡

1. **설계:** 어느 리소스의 C/R/U/D인지 정하고, 주소·요청·응답·오류를 이 규칙대로 OpenAPI에 먼저 쓴다(`contract-change` 스킬). 기존 주소나 응답을 바꾸는 일은 코드 전에 설계 승인을 받는다.
2. **API 테스트:** 화면 없이 서버 테스트로 성공과 오류를 모두 확인한다. 공통 응답 `Accept`와 옛 `Accept` 둘 다 본다.
3. **화면 연결:** 가짜 데이터로 화면 모양과 흐름을 맞춘다.
4. **실제 API 연동:** 가짜를 실제 API로 바꾼다.
5. **UI·시나리오 테스트:** 브라우저에서 실제로 눌러 보고 Network에서 메서드·주소·상태·`Content-Type`·본문이 계약과 같은지 대조한다. 한 조회만 실패하는 부분 실패도 화면에서 확인한다(R3).

## AI에게 시킬 때 붙이는 확인 목록

```text
API 규칙 확인 (docs/dev/api-rules.md) — 어긋나면 고치기 전에 먼저 말해 줘
- [R1] 복수 명사, 2단계 기본(3단계는 이유), 주소에 shopId 없음(세션에서 매장)
- [R2] 동작 주소 대신 리소스 CRUD. 예외면 이유 한 줄
- [R3] 조회는 리소스별, 한 응답에 여러 리소스 섞지 않기, 화면은 리소스별 오류·재시도, 못 읽은 구간을 빈 시간으로 보이지 않기
- [R4] { success, data, error } (Accept 선택형), data 안은 리소스 이름 단수/복수, items 금지, HTTP 상태 유지, 주소에 있는 값 빼기
- [R5] 오류 { code, message(원장님께 보일 한국어, 개인정보 없음), details }, 401→400→404→422→409 순서, 멱등 키 재사용 422 ≠ 버전 충돌 409, 다른 매장 404
- [R6] Idempotency-Key + idempotentWrite, version, shop 격리, UTC ISO-8601
- [R7] 커서 목록, limit 20/최대 100
- [R8] OpenAPI 먼저 → 서버 테스트 → 화면 → Network 대조·부분 실패 확인
```
