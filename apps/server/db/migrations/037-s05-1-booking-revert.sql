-- S05-1 카드 수락으로 등록된 예약의 24시간 되돌리기(D-118·M6-R25·AC-M6-8, 설계 24 D4).
-- revertible_until: 되돌리기 대상이면 "이 시각 전까지 되돌릴 수 있다", NULL이면 대상이 아니다(손 입력 예약).
--   등록 트랜잭션이 INSERT 때 clock_timestamp() + 24시간을 쓴다. 판정은 서버가 매장 쓰기 잠금 안에서 SQL 시계로 한다.
-- bv_app에는 INSERT만 준다. UPDATE가 없어 앱 코드가 기한을 늘리거나 대상으로 바꿀 수 없다.
-- ADD COLUMN(기본값 없음)은 DDL이라 행 트리거(version·이력)를 부르지 않는다. 지금 있는 예약은 모두 NULL(대상 아님)이다.
-- 034·035·036은 열린 PR(#214·#217·#226)이 쓰고 있어 037을 쓴다. 머지 직전에 다시 확인한다.
ALTER TABLE crm.appointment_m1 ADD COLUMN revertible_until timestamptz;
GRANT INSERT (revertible_until) ON crm.appointment_m1 TO bv_app;

-- 홈 되돌리기 목록(GET /api/appointments?revertible=true): 기한 내림차순·id 오름차순.
CREATE INDEX appointment_m1_revertible ON crm.appointment_m1 (shop_id, revertible_until DESC, id)
  WHERE revertible_until IS NOT NULL;
