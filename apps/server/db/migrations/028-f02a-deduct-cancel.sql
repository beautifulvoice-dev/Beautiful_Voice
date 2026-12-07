-- F02-a 완료 카드 차감취소(정본 D-71·D-79, 카본 12/06 결정 10). 차감 하나에 반대 거래(deduct_cancel) 하나만 건다.
-- 원래 차감은 고치지 않는다. 같은 트랜잭션에서 그 예약·회차의 보내기 전 사후 문자를 취소하고(deduction_cancelled)
-- 대기 보완 카드를 치운다. 번호: 문자 설계(21)는 029를 쓴다. PR 직전 main의 마지막 번호 + 1로 다시 맞춘다.
-- 주의: 이 파일은 sms_messages_check·reschedule_pre_visit_only 정책·protect_approved_sms_content 트리거·
-- action_cards_dismiss_reason_check를 지우고 목록 전체로 다시 만든다. 같은 목록을 고치는 다음 마이그레이션은
-- 여기 값(deduction_cancelled 포함)을 그대로 이어받아야 한다. 빠뜨리면 차감취소가 조용히 막힌다.

-- 반대 거래가 되돌린 원래 거래. 매장 포함 FK라 다른 매장 거래를 가리킬 수 없다.
-- CHECK 이름은 label_sign보다 뒤에 정렬되게 둔다(PostgreSQL은 이름순으로 검사해 첫 위반을 알린다 — s4 테스트가 label_sign을 기대).
ALTER TABLE crm.wallet_entry ADD COLUMN reverses_entry_id uuid,
  ADD CONSTRAINT wallet_entry_reverses_fk FOREIGN KEY (shop_id, reverses_entry_id) REFERENCES crm.wallet_entry (shop_id, id),
  ADD CONSTRAINT wallet_entry_reverses_pair CHECK ((label = 'deduct_cancel') = (reverses_entry_id IS NOT NULL));
-- 같은 차감은 한 번만 취소된다. 지움 표시와 상관없이 막는다(직접 삭제 기능은 하지 않기로 함).
CREATE UNIQUE INDEX wallet_entry_one_cancel_per_deduct ON crm.wallet_entry (shop_id, reverses_entry_id)
  WHERE reverses_entry_id IS NOT NULL;
GRANT INSERT (reverses_entry_id) ON crm.wallet_entry TO bv_app;
-- 발송 워커는 사후 문자를 선점할 때 그 회차에 차감취소가 있는지 본다(sms-dispatch.ts).
GRANT SELECT (label, appointment_id, cycle_seq) ON crm.wallet_entry TO bv_system;

-- 취소 사유 deduction_cancelled: 026과 같은 세 곳(CHECK·앱 역할 정책·보호 트리거)을 함께 넓힌다.
-- 이 정책·트리거를 다시 만드는 다음 마이그레이션은 deduction_cancelled를 목록에 남겨야 한다.
ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_check CHECK (
  status = 'cancelled' AND cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_completed', 'appointment_reverted',
    'deduction_cancelled')
  OR cancel_reason IS NULL);

DROP POLICY reschedule_pre_visit_only ON crm.sms_messages;
CREATE POLICY reschedule_pre_visit_only ON crm.sms_messages AS RESTRICTIVE FOR UPDATE TO bv_app
  USING ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'skipped_last_minute', 'cancelled', 'blocked_missing_vars'))
    OR (kind = 'post_visit_approved' AND status = 'queued'))
  WITH CHECK ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'skipped_last_minute', 'cancelled', 'blocked_missing_vars'))
    OR (kind = 'post_visit_approved' AND status = 'cancelled'
      AND cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_reverted', 'deduction_cancelled')));

CREATE OR REPLACE FUNCTION crm.protect_approved_sms_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind = 'post_visit_approved'
      AND NEW.cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_reverted', 'deduction_cancelled')
      AND to_jsonb(NEW) - ARRAY['status','cancel_reason','version','updated_at']
        IS DISTINCT FROM to_jsonb(OLD) - ARRAY['status','cancel_reason','version','updated_at'] THEN
    RAISE EXCEPTION 'The app can only cancel an approved post-visit message' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

-- 차감을 취소하면 저장된 차감 값으로 나갈 사후 문자 보완 카드([빈칸 채우기]·[다시 보내기])도 치운다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_dismiss_reason_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_dismiss_reason_check CHECK (dismiss_reason IN (
  'user', 'rescheduled', 'status_changed', 'recording_hidden', 'reverted', 'sms_opt_out', 'phone_changed', 'deduction_cancelled'));
