-- DB 정리(ADR-0010): 행동 기록 crm.action_logs → 공통 기록 crm.event_log. 이번 단계는 이름과 보관 기한 칸만 바꾼다.
-- 칸·제약·인덱스·RLS 정책·칸 권한은 이름을 따라간다(이 표를 글자로 쓰는 함수·정책은 없다).
-- 예약 이력(appointment_m1_event)·지갑 고친 내역(wallet_entry_revision)을 옮기는 것은 다음 단계다.
ALTER TABLE crm.action_logs RENAME TO event_log;

-- 보관 기한: 비어 있으면 영구 보관(동의·돈 기록을 옮길 때 쓴다). 지금 행동 기록은 지금처럼 90일이다.
ALTER TABLE crm.event_log ADD COLUMN expires_at timestamptz;
ALTER TABLE crm.event_log ALTER COLUMN expires_at SET DEFAULT clock_timestamp() + interval '90 days';
ALTER TABLE crm.event_log NO FORCE ROW LEVEL SECURITY;
UPDATE crm.event_log SET expires_at = recorded_at + interval '90 days';
ALTER TABLE crm.event_log FORCE ROW LEVEL SECURITY;
-- 1분 작업자는 기한이 지난 줄만 지운다. 기한이 없는 줄(영구 보관)은 지우지 못한다.
DROP POLICY retain_recent_action_logs ON crm.event_log;
CREATE POLICY retain_until_expiry ON crm.event_log AS RESTRICTIVE FOR DELETE TO bv_system
  USING (expires_at IS NOT NULL AND expires_at < clock_timestamp());
GRANT SELECT (expires_at) ON crm.event_log TO bv_system;
