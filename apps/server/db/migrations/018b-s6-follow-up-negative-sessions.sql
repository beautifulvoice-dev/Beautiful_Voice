-- S6: 원장이 고른 횟수권은 잔여보다 많이 차감할 수 있다(rev.3.1 지갑 — 마이너스 잔액 허용).
-- 그래서 보완 카드(sms_follow_up)의 확정 잔여 횟수(remainingSessions)도 음수일 수 있다.
-- 018의 이름 없는 kind별 CHECK에서 그 정규식만 '^-?[0-9]+$'로 바꾸고 나머지 조건은 그대로 다시 건다.
-- 번호: 마이그레이션은 파일 이름별로 적용 기록(crm.schema_migration)을 남기므로 이미 019를 적용한 DB에도
-- 이 파일이 따로 적용된다. 018 표만 고치는 수정이라 018a처럼 018 뒤에 두고, 열린 PR의 020·021과 겹치지 않게 한다.
DO $$
DECLARE
  found text[];
BEGIN
  SELECT array_agg(conname) INTO found FROM pg_constraint
   WHERE conrelid = 'crm.action_cards'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%remainingSessions%';
  IF coalesce(array_length(found, 1), 0) <> 1 THEN
    RAISE EXCEPTION 'expected one action_cards CHECK on remainingSessions, found %', found;
  END IF;
  EXECUTE format('ALTER TABLE crm.action_cards DROP CONSTRAINT %I', found[1]);
END $$;

ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_payload_check CHECK ((CASE kind
  WHEN 'completion_cycle' THEN appointment_start_at IS NOT NULL AND appointment_duration_min IS NOT NULL
    AND source_action_card_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL AND conflicting_customer_id IS NULL
  WHEN 'sms_follow_up' THEN source_action_card_id IS NOT NULL AND follow_up_reason IN
    ('missing_phone', 'invalid_phone', 'missing_template', 'invalid_template')
    AND conflicting_customer_id IS NULL AND CASE confirmed_deduction->>'kind'
      WHEN 'none' THEN true
      WHEN 'amount' THEN confirmed_deduction->>'amount' ~ '^[1-9][0-9]*$' AND confirmed_deduction->>'walletBalance' ~ '^-?[0-9]+$'
      WHEN 'sessions' THEN confirmed_deduction->>'sessions' ~ '^[1-9][0-9]*$'
        AND confirmed_deduction->>'remainingSessions' ~ '^-?[0-9]+$' AND btrim(confirmed_deduction->>'passName') <> ''
    END
  WHEN 'choice' THEN source_action_card_id IS NOT NULL AND follow_up_reason = 'merge_customers'
    AND conflicting_customer_id <> customer_id AND confirmed_deduction IS NULL
END) IS TRUE);
