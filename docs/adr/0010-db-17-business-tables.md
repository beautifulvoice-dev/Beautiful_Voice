# 0010. 업무 테이블을 27개에서 17개로 정리

- 상태: Proposed
- 날짜: 2026-12-10
- 결정자: 주드(제안). 옵마·해나 검토 후 Accepted로 바꾼다
- 관련: 12/08 멘토 피드백(테이블 수), ADR-0002(쓰기 위험 단계), ADR-0009(매장 범위), 절대 규칙 3·4·5·6, PR #250·#251

## 맥락
마이그레이션 041 기준 `crm` 스키마의 업무 테이블은 27개다(리뷰 중인 #243의 `wallet_entry_revision` 포함, `schema_migration` 제외).
기능마다 표를 새로 만들어 온 결과, 매장당 1벌인 설정이 따로 있고 이력·배치 표가 기능마다 흩어져 있다. 옛 예약 표처럼 코드가 쓰지 않는 표도 남아 있었다.
12/21 기능 동결 전에 앱(v2.6.1)의 녹음·알림·통화 받기를 붙여야 해서, 받은 연락을 담을 자리도 정해야 한다.

## 고려한 선택지
1. 지금 구조 유지(27개) — 바꿀 위험이 없다 / 새 기능마다 이력·배치 표가 늘고, 매장 설정을 읽을 때마다 표 세 개를 붙인다. 앱 받기용 표를 더하면 29개가 된다
2. 16개까지 줄이기(배치 표도 공통 기록으로) — 표 수가 가장 적다 / 일괄 완료·장부 가져오기의 작업 점유와 중복 키가 사라져, 서버 재시작이나 재전송 때 차감·고객 등록이 두 번 될 수 있다
3. 17개 — 1:1로 붙는 것은 본체에, 흩어진 이력은 공통 기록 하나에, 배치는 공통 작업 하나에 모으고, 복구 방식이 다른 예약·지갑·문자·카드·받은 연락은 따로 둔다 / 단계마다 데이터 이전과 코드 전환이 필요하다

## 결정
3번. 정리 후 17개는 아래와 같다. API 계약은 바꾸지 않고 저장 구조만 단계적으로 옮긴다.

| 영역 | 표 | 지금 표에서 |
| --- | --- | --- |
| 매장·계정 | `shop` | `shop` + `shop_settings` + `sms_templates`(JSONB 칸 2개) |
| 매장·계정 | `shop_member` | `user_membership` + `owner_invite` + `owner_consent`(지금 값은 칸, 동의·초대 이력은 `event_log`) |
| 매장·계정 | `owner_session` | 그대로(웹·앱 기기 세션) |
| 기준 정보 | `staff`, `menu` | 그대로 |
| 고객 | `customer`, `customer_note` | 그대로(이름만 단수형) |
| 예약 | `appointment` | `appointment_m1` 이름 정리. 006 옛 표 2개는 삭제(#250) |
| 예약 | `calendar_block` | + `calendar_block_staff` + `shop_closure`(`staff_id` 행, `group_id`로 묶음) |
| 지갑 | `customer_pass`, `wallet_entry` | 그대로. 고친 내역은 `event_log` |
| 카드·문자 | `action_card` | + `card_outcomes`(결과 칸). 종류별 칸은 `payload` JSONB |
| 카드·문자 | `sms_message` | 그대로 |
| 받은 연락 | `inbound_contact` | 새로(#251). 원본 불변, 지금 전사·정리 칸만 고침 |
| 공통 | `event_log` | `action_logs` + `appointment_m1_event` + `wallet_entry_revision` |
| 공통 | `batch_job` | `completion_batches` + `completion_batch_items` + `customer_imports` |
| 공통 | `idempotency_key` | 그대로 |

모든 표에 같은 규칙을 건다: `shop_id` + `UNIQUE (shop_id, id)` + 복합 FK, RLS `FORCE`, `bv_app` 칸 단위 GRANT, 상태는 `text` + `CHECK`, 이름은 단수형.
JSONB로 옮기는 값은 다른 표가 가리키지 않고, 따로 검색하지 않고, 본체와 한 번에 읽는 값만이다. 모양은 서버 스키마로 검사한다.

적용 순서(단계마다 마이그레이션 1개·PR 1개, 새 표·칸 → 데이터 복사·건수 대조 → 코드 전환 → 옛 표 삭제는 다음 배포):
1. 옛 예약 표 삭제(#250) → 열린 PR이 정리된 뒤 `appointment_m1` 이름 정리
2. 받은 연락 표(#251) — 앱 받기 API와 함께, 동결 전
3. `action_logs` → `event_log`(+ `expires_at`), 예약 이력·지갑 고친 내역 이전
4. 원장 3개 → `shop_member`(동의·초대 이력이 3단계 `event_log`에 의존)
5. 매장 설정·문자 양식 → `shop`, 카드 결과 → `action_card`
6. 일정 막기 3개 → `calendar_block`
7. 배치 → `batch_job`, 카드 종류별 칸 → `payload`(12/28 시연 뒤)

3~6단계는 팀원 열린 PR(#243 지갑, 카드 화면 PR들)이 같은 표를 고치므로, 그 PR들이 머지된 뒤 한 단계씩 진행한다.

## 결과
- 좋아지는 점: 표 27 → 17. 매장 설정은 한 행으로 읽는다. 이력 조회가 `event_log` 하나라 행동 기록 도구(why_not 등)와 화면이 같은 곳을 본다. 앱 받기 자리가 동결 전에 생긴다.
- 감수하는 점: JSONB로 옮긴 값은 DB CHECK 대신 서버 검사에 기댄다. `event_log`가 커지면(1천만 행 이상) 월별 파티션이 필요하다. 단계마다 데이터 이전 마이그레이션을 쓴다.
- 되돌리는 비용: 단계별로 옛 표를 다음 배포까지 남기므로, 그 사이에는 코드 전환만 되돌리면 된다. 옛 표를 지운 뒤에는 새 마이그레이션으로 표를 다시 만들고 데이터를 거꾸로 옮겨야 한다.
- 재검토 조건: 한 매장에 원장·직원이 여럿 붙게 되면(`shop_member` 1:1 가정이 깨짐), 카드 종류별 칸을 `payload`로 모은 뒤 통계 쿼리가 느려지면, `event_log` 쓰기가 예약 쓰기 지연을 늘리면.
