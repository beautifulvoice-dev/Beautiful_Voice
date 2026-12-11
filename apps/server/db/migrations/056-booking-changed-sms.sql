-- 변경 확정 문자(M7-R10·S5-R1, D-79): 원장이 손으로 예약 시각을 옮길 때 고르면 손님에게 한 통.
-- 051(등록 확정 문자) 위에 쌓는다. 055(고객 검색, #266)와는 서로 의존하지 않는다. 변경 카드 수락(D-160)도 같은 종류·같은 엔진(planBookingChange)을 쓴다.

-- 1. 문자 종류. 등록 확정 문자와 같은 모양(예약·받는 번호·예약 시각·그려 둔 본문)이다.
--    한 예약에 여러 번 옮길 수 있어 예약당 하나로 막지 않는다. 한 번 저장(예약 판)에 한 통은 operation_key가 지킨다.
--    옛 시각으로 잡힌 안 나간 변경 문자는 발송 워커가 "예약 시각이 다르다"로 취소한다(등록 확정 문자와 같다).
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_kind_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_kind_check
  CHECK (kind IN ('pre_visit_auto', 'post_visit_approved', 'booking_confirmed', 'booking_changed'));
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_booking_changed_shape CHECK (kind <> 'booking_changed' OR (
  appointment_id IS NOT NULL AND appointment_start_at IS NOT NULL AND action_card_id IS NULL AND recipient_phone IS NOT NULL
  AND rendered_body IS NOT NULL AND byte_length IS NOT NULL AND message_type IS NOT NULL
  AND ((message_type = 'SMS' AND byte_length <= 90 AND lms_title IS NULL) OR (message_type = 'LMS' AND byte_length > 90 AND lms_title IS NOT NULL))));

-- 2. 기본 문구(부록 91.1 확정(변경)). 새 매장은 054 칸 기본값으로 받고, 이미 있는 매장에는 지금 넣는다.
--    양식 화면·API는 기본 4종만 다루므로(TEMPLATE_KEYS) 이 줄은 아직 화면에 보이지 않는다(M7-F10 다음).
CREATE OR REPLACE FUNCTION crm.default_sms_templates()
RETURNS TABLE (template_key text, body text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.'),
    ('post_session', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_amount', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_general', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('confirm_booking', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약되었습니다. 감사합니다.'),
    ('confirm_change', '[{매장 이름}] {고객 이름}님, 예약이 {예약 날짜·시간}으로 변경되었습니다.')
$$;
-- 운영 RDS 마이그레이션 계정은 RLS를 우회하지 못한다 — 풀지 않으면 0행으로 조용히 지나간다(051과 같음).
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
UPDATE crm.shop SET sms_templates = sms_templates || jsonb_build_object('confirm_change', jsonb_build_object(
  'id', gen_random_uuid(), 'body', '[{매장 이름}] {고객 이름}님, 예약이 {예약 날짜·시간}으로 변경되었습니다.',
  'version', 1, 'updated_at', clock_timestamp()))
 WHERE NOT sms_templates ? 'confirm_change';
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;

-- 3. 앱 서버는 예약 수정 트랜잭션에서 한 줄을 넣는다(018 INSERT 칸 권한 그대로). 고치기는 없다 — 018·028의
--    bv_app 수정 제한 정책이 booking_changed를 받지 않는다. 발송 워커(bv_system)는 사전 안내와 같게 보낸다.
