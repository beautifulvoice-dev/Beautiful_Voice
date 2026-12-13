-- S05 예약 등록·문의 카드(M5-F1·F2, 계약 #229)를 완료 계열 카드와 같은 표에 둔다(ADR-0010: 카드는 action_card 하나).
-- 완료 계열 카드(completion_cycle·sms_follow_up·choice)는 지금 칸·제약을 그대로 쓴다.
-- 새 카드는 아직 예약이 없고 처음 보는 손님일 수 있어 예약·고객 칸이 비고, 종류별 값은 payload JSONB 하나에 둔다.
-- payload 모양은 서버(src/actions/home-cards.ts)가 검사하고, DB는 종류와 꼭 있어야 할 칸만 본다.
ALTER TABLE crm.action_cards
  ADD COLUMN contact_id uuid,
  ADD COLUMN payload jsonb,
  ADD COLUMN expires_at timestamptz,
  ADD CONSTRAINT action_cards_contact_fkey FOREIGN KEY (shop_id, contact_id) REFERENCES crm.inbound_contact (shop_id, id);

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_check
  CHECK (kind IN ('completion_cycle', 'sms_follow_up', 'choice', 'booking_registration', 'inquiry'));

ALTER TABLE crm.action_cards ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE crm.action_cards ALTER COLUMN appointment_id DROP NOT NULL;
ALTER TABLE crm.action_cards ALTER COLUMN appointment_version DROP NOT NULL;

-- 종류마다 쓰는 칸을 나눈다. 완료 계열은 예전처럼 예약·고객이 꼭 있고 새 칸은 비어 있다.
-- 예약·문의 카드는 예약을 가리키지 않고(수락 때 만든다), 내용·만료가 꼭 있고 완료 계열 칸은 비어 있다.
-- CASE가 NULL이면 CHECK가 그냥 통과하므로 IS TRUE로 닫는다(payload에 칸이 없으면 jsonb_typeof가 NULL).
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_columns_by_kind CHECK ((CASE
  WHEN kind IN ('completion_cycle', 'sms_follow_up', 'choice') THEN
    customer_id IS NOT NULL AND appointment_id IS NOT NULL AND appointment_version IS NOT NULL
    AND contact_id IS NULL AND payload IS NULL AND expires_at IS NULL
  ELSE
    appointment_id IS NULL AND appointment_version IS NULL AND source_action_card_id IS NULL AND source_sms_id IS NULL
    AND follow_up_reason IS NULL AND confirmed_deduction IS NULL AND conflicting_customer_id IS NULL
    AND initial_deduction IS NULL AND expires_at IS NOT NULL
    AND jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'summary') = 'string'
    AND jsonb_typeof(payload->'receivedAt') = 'string'
END) IS TRUE);

-- 018·025의 완료 계열 칸 검사(kind별 CASE)는 새 종류에서 NULL이 되어 걸린다 — 새 종류는 위 검사가 맡는다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_payload_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_payload_check CHECK (kind IN ('booking_registration', 'inquiry') OR (CASE kind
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

-- 대기 목록의 예약·문의 카드: 만료 전 것을 생긴 순서로(계약 GET /api/actions).
CREATE INDEX action_cards_pending_home ON crm.action_cards (shop_id, created_at, id)
  WHERE status = 'pending' AND kind IN ('booking_registration', 'inquiry');
-- 같은 받은 연락으로 대기 카드가 두 장 생기지 않는다(앱 재전송·워커 재시도).
CREATE UNIQUE INDEX action_cards_one_pending_by_contact ON crm.action_cards (shop_id, contact_id)
  WHERE contact_id IS NOT NULL AND status = 'pending';

-- 앱 서버만 새 카드를 만든다(받은 연락 처리·원장 명령). 018의 제한 정책은 보완 카드만 허용하므로 새 종류를 OR로 더한다.
DROP POLICY app_insert_completion_follow_up ON crm.action_cards;
CREATE POLICY app_insert_cards ON crm.action_cards AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind IN ('booking_registration', 'inquiry') OR (kind IN ('sms_follow_up', 'choice') AND EXISTS (
    SELECT 1 FROM crm.action_cards parent
    WHERE parent.shop_id = action_cards.shop_id AND parent.id = action_cards.source_action_card_id
      AND parent.customer_id = action_cards.customer_id AND parent.appointment_id = action_cards.appointment_id
      AND parent.cycle_seq = action_cards.cycle_seq AND parent.kind = 'completion_cycle'
      AND parent.status = CASE WHEN action_cards.kind = 'choice' THEN 'pending' ELSE 'resolved' END
  )));
GRANT INSERT (contact_id, payload, expires_at, priority_rank) ON crm.action_cards TO bv_app;
-- 같은 손님의 새 연락이 오면 카드 내용·만료를 바꾼다(version은 action_cards_next_version 트리거가 올린다).
GRANT UPDATE (payload, expires_at) ON crm.action_cards TO bv_app;
