-- S2-14 번호 변경 [다시 보내기] 카드(rev.3.1 §4.1-3 ②, MS-38).
-- 원장이 승인한 사후 문자가 번호 변경으로 송신 전에 취소되면(cancel_reason = 'phone_changed'),
-- 새 번호로 보낼 sms_follow_up(follow_up_reason = 'phone_changed') 카드를 만든다. 카드는 어떤 문자를 다시 보내는지
-- source_sms_id로 가리키고, 처리하면 그 문자의 승인된 본문을 그대로 새 번호로 대기열에 올린다(본문은 다시 렌더링하지 않는다).
-- 번호: 022(#134)·023(#137)·024(#138)가 열린 PR에 있어 025를 쓴다.

-- 같은 회차에 [빈칸 채우기] 카드를 처리한 뒤 번호가 다시 바뀌면 같은 회차에 보완 카드가 또 생긴다.
-- 회차당 1장은 "대기 중인 보완 카드"에만 건다. 완료 카드·병합 선택 카드는 지금처럼 회차당 1장.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_shop_id_kind_appointment_id_cycle_seq_key;
CREATE UNIQUE INDEX action_cards_one_per_cycle ON crm.action_cards (shop_id, kind, appointment_id, cycle_seq)
  WHERE kind <> 'sms_follow_up';
CREATE UNIQUE INDEX action_cards_one_pending_follow_up_per_cycle ON crm.action_cards (shop_id, appointment_id, cycle_seq)
  WHERE kind = 'sms_follow_up' AND status = 'pending';

ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_shop_id_id_key UNIQUE (shop_id, id);
ALTER TABLE crm.action_cards ADD COLUMN source_sms_id uuid,
  ADD CONSTRAINT action_cards_source_sms_fkey FOREIGN KEY (shop_id, source_sms_id) REFERENCES crm.sms_messages (shop_id, id);
CREATE INDEX action_cards_by_source_sms ON crm.action_cards (shop_id, source_sms_id) WHERE source_sms_id IS NOT NULL;

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_payload_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_payload_check CHECK ((CASE kind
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

GRANT INSERT (source_sms_id) ON crm.action_cards TO bv_app;
