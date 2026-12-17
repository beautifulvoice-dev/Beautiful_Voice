-- 069 되돌리기: bv_app 네이버 작업 권한을 060으로. 이미 들어간 막기 종류 작업은 그대로 둔다(실행기 bv_system이 처리).
REVOKE INSERT (previous_slot_start_at, previous_slot_end_at) ON crm.naver_job FROM bv_app;
DROP POLICY app_insert_queued ON crm.naver_job;
CREATE POLICY app_insert_confirm_only ON crm.naver_job AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind = 'confirm_request' AND status = 'queued');
DROP POLICY app_owner_moves ON crm.naver_job;
CREATE POLICY app_owner_moves ON crm.naver_job AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (status IN ('queued', 'blocked', 'failed'))
  WITH CHECK (status IN ('queued', 'resolved_manually') OR (status = 'superseded' AND reason_code = 'disconnected'));
