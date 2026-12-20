-- J2 등록 확정 문자(M7-F1, S5-R1·R4·R7, M7-R4·R5): 예약 카드 수락·손 입력 저장 뒤 손님에게 한 통.
-- 049·050(#251·#253)이 다른 PR이라 051을 쓴다. 변경·취소 확정 문자(M7-R10)와 되돌리기 정리(M7-R15)는 다음 PR이다.

-- 1. 문자 종류. 사전 안내처럼 예약·받는 번호·예약 시각이 꼭 있고, 본문을 넣을 때 이미 그려 둔다.
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_kind_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_kind_check
  CHECK (kind IN ('pre_visit_auto', 'post_visit_approved', 'booking_confirmed'));
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_booking_confirmed_shape CHECK (kind <> 'booking_confirmed' OR (
  appointment_id IS NOT NULL AND appointment_start_at IS NOT NULL AND action_card_id IS NULL AND recipient_phone IS NOT NULL
  AND rendered_body IS NOT NULL AND byte_length IS NOT NULL AND message_type IS NOT NULL
  AND ((message_type = 'SMS' AND byte_length <= 90 AND lms_title IS NULL) OR (message_type = 'LMS' AND byte_length > 90 AND lms_title IS NOT NULL))));
-- 예약 하나에 등록 확정 문자는 한 번만 만든다(수락 재전송·멱등). 보낸 뒤 되돌리기 등은 다음 PR의 취소 문자가 맡는다.
CREATE UNIQUE INDEX sms_messages_one_booking_confirmed ON crm.sms_messages (shop_id, appointment_id)
  WHERE kind = 'booking_confirmed';

-- 2. 기본 문구(부록 91.1 확정(등록)). 새 매장은 031 함수로 받고, 이미 있는 매장에는 지금 넣는다.
--    양식 화면·API(sms.openapi)는 기본 4종만 다루므로(TEMPLATE_KEYS) 이 줄은 아직 화면에 보이지 않는다(M7-F10 다음).
CREATE OR REPLACE FUNCTION crm.default_sms_templates()
RETURNS TABLE (template_key text, body text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.'),
    ('post_session', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_amount', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_general', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('confirm_booking', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약되었습니다. 감사합니다.')
$$;
-- 운영 RDS 마이그레이션 계정은 RLS를 우회하지 못한다. shop도 FORCE라 풀지 않으면 0행으로 조용히 지나간다(009·019와 같음, #254 리뷰).
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.sms_templates NO FORCE ROW LEVEL SECURITY;
INSERT INTO crm.sms_templates (shop_id, template_key, body)
SELECT s.id, d.template_key, d.body FROM crm.shop s CROSS JOIN crm.default_sms_templates() d
 WHERE d.template_key = 'confirm_booking'
ON CONFLICT (shop_id, template_key) DO NOTHING;
ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;

-- 3. 앱 서버는 수락·저장 트랜잭션에서 확정 문자 한 줄을 넣는다(018의 INSERT 칸 권한 그대로).
--    고치기는 아직 없다 — 018·028의 bv_app 수정 제한 정책이 booking_confirmed를 받지 않는다(되돌리기 정리 PR에서 연다).
--    발송 워커(bv_system)는 018 칸 권한(status·scheduled_at·claimed_at 등)으로 사전 안내와 같게 보낸다.
