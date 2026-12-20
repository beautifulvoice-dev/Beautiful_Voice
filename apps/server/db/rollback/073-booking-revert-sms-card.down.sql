-- 073 되돌리기: 취소 문자 카드·취소 문자 값을 뺀다. 먼저 그 줄이 없어야 한다 — 있으면 제약을 다시 걸 때 실패한다(일부러 멈춤).
-- 매장 양식의 confirm_cancel 칸은 남겨 둔다(화면·서버가 읽지 않으면 무해, 지우면 원장 수정본이 사라질 수 있다).
DROP POLICY app_insert_cards ON crm.action_cards;
CREATE POLICY app_insert_cards ON crm.action_cards AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link',
                       'follow_up', 'command_confirm')
    OR (kind IN ('sms_follow_up', 'choice') AND EXISTS (
    SELECT 1 FROM crm.action_cards parent
    WHERE parent.shop_id = action_cards.shop_id AND parent.id = action_cards.source_action_card_id
      AND parent.customer_id = action_cards.customer_id AND parent.appointment_id = action_cards.appointment_id
      AND parent.cycle_seq = action_cards.cycle_seq AND parent.kind = 'completion_cycle'
      AND parent.status = CASE WHEN action_cards.kind = 'choice' THEN 'pending' ELSE 'resolved' END
  )));

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_outcome_kind;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_outcome_kind CHECK (outcome IS NULL
  OR kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link'));

-- columns_by_kind도 058 정의로.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_columns_by_kind;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_columns_by_kind CHECK ((CASE
  WHEN kind IN ('completion_cycle', 'sms_follow_up', 'choice') THEN
    customer_id IS NOT NULL AND appointment_id IS NOT NULL AND appointment_version IS NOT NULL
    AND contact_id IS NULL AND payload IS NULL AND expires_at IS NULL AND cardinality(contact_ids) = 0
    AND target_appointment_id IS NULL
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

-- kind_payload_check는 058 정의로: booking_revert_sms 갈래를 빼면 그 종류 줄은 CASE가 NULL → IS TRUE 실패로 막힌다.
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
END) IS TRUE);

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_check CHECK (kind IN (
  'completion_cycle', 'sms_follow_up', 'choice', 'booking_registration', 'inquiry',
  'booking_change', 'booking_cancel', 'customer_link', 'follow_up', 'command_confirm'));

DROP INDEX crm.sms_messages_one_booking_cancelled;
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_booking_cancelled_shape;
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_kind_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_kind_check
  CHECK (kind IN ('pre_visit_auto', 'post_visit_approved', 'booking_confirmed', 'booking_changed'));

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
