-- 되돌리기 취소 문자 카드(D-143·D-144, M7-R15·M7-F13). 새 표 없이 CHECK·정책 값만 늘린다(ADR-0010, 업무 표 22).
-- 24시간 되돌리기 때 확정·변경·사전 안내 문자가 한 통이라도 나갔으면 카드(booking_revert_sms) 한 장을 만들고,
-- 원장이 수락하면 취소 문자(booking_cancelled) 한 통을 대기 줄에 넣는다(Tier 3, 원장 승인 뒤에만).

-- 1. 문자 종류. 등록·변경 확정 문자와 같은 모양이고, 예약 하나에 취소 문자는 한 통뿐이다(수락 재전송·멱등의 마지막 방어선).
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_kind_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_kind_check
  CHECK (kind IN ('pre_visit_auto', 'post_visit_approved', 'booking_confirmed', 'booking_changed', 'booking_cancelled'));
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_booking_cancelled_shape CHECK (kind <> 'booking_cancelled' OR (
  appointment_id IS NOT NULL AND appointment_start_at IS NOT NULL AND action_card_id IS NULL AND recipient_phone IS NOT NULL
  AND rendered_body IS NOT NULL AND byte_length IS NOT NULL AND message_type IS NOT NULL
  AND ((message_type = 'SMS' AND byte_length <= 90 AND lms_title IS NULL) OR (message_type = 'LMS' AND byte_length > 90 AND lms_title IS NOT NULL))));
CREATE UNIQUE INDEX sms_messages_one_booking_cancelled ON crm.sms_messages (shop_id, appointment_id)
  WHERE kind = 'booking_cancelled';

-- 2. 카드 종류(최신 정의는 058·066). 모양은 payload(본문·원래 문자 id)에 두고, 예약·고객 칸은 되돌린 예약이다.
--    예약 하나에 한 장은 058·062의 action_cards_one_per_cycle(shop_id, kind, appointment_id, cycle_seq)이 막는다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_check CHECK (kind IN (
  'completion_cycle', 'sms_follow_up', 'choice', 'booking_registration', 'inquiry',
  'booking_change', 'booking_cancel', 'customer_link', 'follow_up', 'command_confirm', 'booking_revert_sms'));

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_payload_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_payload_check CHECK (kind IN (
  'booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link', 'follow_up', 'command_confirm')
  OR (CASE kind
  WHEN 'completion_cycle' THEN appointment_start_at IS NOT NULL AND appointment_duration_min IS NOT NULL
    AND source_action_card_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL AND conflicting_customer_id IS NULL
    AND source_sms_id IS NULL
  WHEN 'sms_follow_up' THEN source_action_card_id IS NOT NULL AND conflicting_customer_id IS NULL AND CASE
    WHEN follow_up_reason = 'phone_changed' THEN source_sms_id IS NOT NULL AND confirmed_deduction IS NULL
    WHEN follow_up_reason IN ('missing_phone', 'invalid_phone', 'missing_template', 'invalid_template') THEN source_sms_id IS NULL
      AND CASE confirmed_deduction->>'kind'
        WHEN 'none' THEN true
        WHEN 'amount' THEN confirmed_deduction->>'amount' ~ '^[1-9][0-9]*$' AND confirmed_deduction->>'walletBalance' ~ '^-?[0-9]+$'
        WHEN 'sessions' THEN confirmed_deduction->>'sessions' ~ '^[1-9][0-9]*$'
          AND confirmed_deduction->>'remainingSessions' ~ '^-?[0-9]+$' AND btrim(confirmed_deduction->>'passName') <> ''
      END
  END
  WHEN 'choice' THEN source_action_card_id IS NOT NULL AND follow_up_reason = 'merge_customers'
    AND conflicting_customer_id <> customer_id AND confirmed_deduction IS NULL AND source_sms_id IS NULL
  WHEN 'booking_revert_sms' THEN customer_id IS NOT NULL AND appointment_id IS NOT NULL AND expires_at IS NOT NULL
    AND contact_id IS NULL AND source_action_card_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL
    AND conflicting_customer_id IS NULL AND source_sms_id IS NULL
    AND jsonb_typeof(payload->'smsText') = 'string' AND jsonb_typeof(payload->'sentMessageIds') = 'array'
END) IS TRUE);

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_outcome_kind;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_outcome_kind CHECK (outcome IS NULL
  OR kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link', 'booking_revert_sms'));

-- 칸 모양(최신 정의는 058). 연락에서 온 카드가 아니라 summary·receivedAt이 없으니 ELSE가 아닌 제 갈래를 둔다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_columns_by_kind;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_columns_by_kind CHECK ((CASE
  WHEN kind IN ('completion_cycle', 'sms_follow_up', 'choice') THEN
    customer_id IS NOT NULL AND appointment_id IS NOT NULL AND appointment_version IS NOT NULL
    AND contact_id IS NULL AND payload IS NULL AND expires_at IS NULL AND cardinality(contact_ids) = 0
    AND target_appointment_id IS NULL
  WHEN kind = 'booking_revert_sms' THEN
    customer_id IS NOT NULL AND appointment_id IS NOT NULL AND appointment_version IS NOT NULL AND expires_at IS NOT NULL
    AND contact_id IS NULL AND cardinality(contact_ids) = 0 AND target_appointment_id IS NULL
    AND source_action_card_id IS NULL AND source_sms_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL
    AND conflicting_customer_id IS NULL AND initial_deduction IS NULL AND jsonb_typeof(payload) = 'object'
  ELSE
    source_action_card_id IS NULL AND source_sms_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL
    AND conflicting_customer_id IS NULL AND initial_deduction IS NULL
    AND jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'summary') = 'string'
    AND jsonb_typeof(payload->'receivedAt') = 'string'
    AND CASE
      WHEN kind IN ('booking_registration', 'inquiry') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND expires_at IS NOT NULL AND target_appointment_id IS NULL
      WHEN kind IN ('booking_change', 'booking_cancel') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND expires_at IS NOT NULL
      WHEN kind = 'customer_link' THEN
        appointment_id IS NOT NULL AND appointment_version IS NOT NULL AND expires_at IS NOT NULL
        AND target_appointment_id IS NULL
      WHEN kind IN ('follow_up', 'command_confirm') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND contact_id IS NULL AND cardinality(contact_ids) = 0
        AND expires_at IS NULL AND target_appointment_id IS NULL
    END
END) IS TRUE);

-- 3. 앱 서버(되돌리기 트랜잭션)가 카드를 만든다. 058의 제한 정책에 새 종류를 더한다.
DROP POLICY app_insert_cards ON crm.action_cards;
CREATE POLICY app_insert_cards ON crm.action_cards AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link',
                       'follow_up', 'command_confirm', 'booking_revert_sms')
    OR (kind IN ('sms_follow_up', 'choice') AND EXISTS (
    SELECT 1 FROM crm.action_cards parent
    WHERE parent.shop_id = action_cards.shop_id AND parent.id = action_cards.source_action_card_id
      AND parent.customer_id = action_cards.customer_id AND parent.appointment_id = action_cards.appointment_id
      AND parent.cycle_seq = action_cards.cycle_seq AND parent.kind = 'completion_cycle'
      AND parent.status = CASE WHEN action_cards.kind = 'choice' THEN 'pending' ELSE 'resolved' END
  )));

-- 4. 기본 문구(부록 91.1 확정(취소)). @bv/sms DEFAULT_SMS_TEMPLATES와 같아야 한다(a1-open-shop-db가 새 매장 양식과 비교).
--    새 매장은 054 칸 기본값으로 받고, 이미 있는 매장에는 지금 넣는다(064 confirm_change와 같음). 양식 화면은 아직 기본 4종만 다룬다(M7-F10).
CREATE OR REPLACE FUNCTION crm.default_sms_templates()
RETURNS TABLE (template_key text, body text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.'),
    ('post_session', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_amount', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_general', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('confirm_booking', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약되었습니다. 감사합니다.'),
    ('confirm_change', '[{매장 이름}] {고객 이름}님, 예약이 {예약 날짜·시간}으로 변경되었습니다.'),
    ('confirm_cancel', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약이 취소되었습니다.')
$$;
-- 운영 RDS 마이그레이션 계정은 RLS를 우회하지 못한다 — 풀지 않으면 0행으로 조용히 지나간다(051·064와 같음).
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
UPDATE crm.shop SET sms_templates = sms_templates || jsonb_build_object('confirm_cancel', jsonb_build_object(
  'id', gen_random_uuid(), 'body', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약이 취소되었습니다.',
  'version', 1, 'updated_at', clock_timestamp()))
 WHERE NOT sms_templates ? 'confirm_cancel';
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;
