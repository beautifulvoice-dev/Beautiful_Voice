-- v2.6.2: 통화로 날짜·시각을 정한 예약도 수락 없이 캘린더에 넣을 자리(M11 바로 반영, 059 네이버 확정과 나란히).
-- 넣을지 말지는 서버 판정 코드가 정한다(ADR-0002 Tier 1). DB는 마지막 문만 지킨다:
--   1) 매장 스위치 call_agreed_auto_apply(기본 꺼짐). 앱 서버는 읽기만, 켜고 끄기는 운영 명령(bv_provision).
--   2) 수락 없는 등록은 네이버 확정, 또는 근거 통화·고객·24시간 되돌리기가 모두 있는 통화 건만. 문자·카카오톡은 막는다.
--   3) 통화 한 건에 자동 등록 예약 하나. 되돌린 뒤에도 같은 통화로 다시 넣지 못한다.
-- 근거 통화의 말소 보호는 061(erase_inbound_contact가 auto_applied_contact_id를 본다)이 출처를 가리지 않고 맡는다.

-- 1) 매장 스위치. 앱 서버 읽기는 crm.shop 표 SELECT로 이미 된다(061에서 네이버 스위치 칸 GRANT를 같은 이유로 걷었다).
ALTER TABLE crm.shop ADD COLUMN call_agreed_auto_apply boolean NOT NULL DEFAULT false;
GRANT UPDATE (call_agreed_auto_apply) ON crm.shop TO bv_provision;

-- 2) 수락 없는 등록의 출처.
ALTER TABLE crm.appointment DROP CONSTRAINT appointment_auto_applied_is_naver;
ALTER TABLE crm.appointment ADD CONSTRAINT appointment_auto_applied_source CHECK (
  auto_applied_at IS NULL
  -- 네이버 확정(059 그대로).
  OR (created_source = 'naver' AND naver_booking_key IS NOT NULL AND auto_applied_contact_id IS NOT NULL)
  -- 통화 합의: 근거 통화, 정해진 고객, 24시간 되돌리기. 고객 없는 예약은 여전히 네이버만(appointment_customer_or_naver_guest).
  OR (created_source = 'call' AND naver_booking_key IS NULL AND auto_applied_contact_id IS NOT NULL
      AND customer_id IS NOT NULL AND revertible_until IS NOT NULL));

-- 3) 통화 한 건에 자동 등록 하나. 네이버 색인과 달리 상태를 보지 않는다 — 되돌린 통화 건이 재처리로 되살아나면 안 된다.
CREATE UNIQUE INDEX appointment_one_per_call_contact ON crm.appointment (shop_id, auto_applied_contact_id)
  WHERE created_source = 'call' AND auto_applied_at IS NOT NULL;
