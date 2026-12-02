-- 완료 되돌리기(rev.3.1 §5.3, QA#6·7): 웹에서 관리 완료 → 예정·취소·노쇼로 정정하면 같은 트랜잭션에서
-- 승인 완료 카드를 dismissed(reverted)로 바꾸고 회차(cycle_seq)를 올리고, 아직 송신을 확보하지 않은 사후 문자를 취소한다.
-- 그 취소 사유(appointment_reverted)를 문자 표가 받도록 넓힌다. 승인된 본문·수신 번호는 그대로 남긴다(protect 트리거).
-- 번호: 022~025는 열린 PR(#134·#137·#138·#140)이 쓰고 있어 026을 쓴다.

ALTER TABLE crm.sms_messages DROP CONSTRAINT sms_messages_check;
ALTER TABLE crm.sms_messages ADD CONSTRAINT sms_messages_check CHECK (
  status = 'cancelled' AND cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_completed', 'appointment_reverted')
  OR cancel_reason IS NULL);

DROP POLICY reschedule_pre_visit_only ON crm.sms_messages;
CREATE POLICY reschedule_pre_visit_only ON crm.sms_messages AS RESTRICTIVE FOR UPDATE TO bv_app
  USING ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'skipped_last_minute', 'cancelled', 'blocked_missing_vars'))
    OR (kind = 'post_visit_approved' AND status = 'queued'))
  WITH CHECK ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'skipped_last_minute', 'cancelled', 'blocked_missing_vars'))
    OR (kind = 'post_visit_approved' AND status = 'cancelled'
      AND cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_reverted')));

CREATE OR REPLACE FUNCTION crm.protect_approved_sms_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind = 'post_visit_approved' AND NEW.cancel_reason IN ('sms_opt_out', 'phone_changed', 'appointment_reverted')
      AND to_jsonb(NEW) - ARRAY['status','cancel_reason','version','updated_at']
        IS DISTINCT FROM to_jsonb(OLD) - ARRAY['status','cancel_reason','version','updated_at'] THEN
    RAISE EXCEPTION 'The app can only cancel an approved post-visit message' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
