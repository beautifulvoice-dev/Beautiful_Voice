-- v2.6.2 DB 마무리(056~060 후속). 표는 늘리지 않는다.
--   1) 말소 보호: 네이버 자동 등록 예약의 근거 알림(appointment.auto_applied_contact_id)도 지우지 않는다(#285 해나 🟡).
--      예약을 넣는 쪽도 근거 연락을 잠그고 말소 여부를 본다 — 말소와 넣기가 겹쳐도 근거 없는 예약이 남지 않는다(#295 🟡).
--   2) app_device: 고칠 때마다 version·updated_at을 DB가 올린다(#283 해나 🟡). 앱 서버는 이 두 칸을 더 쓰지 않는다.
--   3) 하는 일 없는 칸 권한 두 줄을 거둔다 — 표 전체 권한이 이미 있다(#285 ❔4).
--   4) 개인정보 삭제 요청: 새 표 대신 batch_job 종류 'privacy_deletion'(v2.6.2 명세 064 자리, ADR-0010 표 수 유지).

-- 1) 말소 보호를 예약의 근거 알림까지 넓힌다. 나머지는 058(옵마 수정 포함)과 같다.
CREATE OR REPLACE FUNCTION crm.erase_inbound_contact(p_shop uuid, p_contact uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  erased_trace uuid;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[a-z][a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'erase reason code required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.shop_id', p_shop::text, true);
  -- 연락을 먼저 잠근다 — 같은 때 카드에 붙이는 쪽(contact_ids 트리거의 FOR SHARE)이 끝난 뒤에 카드 확인을 본다.
  PERFORM 1 FROM crm.inbound_contact WHERE shop_id = p_shop AND id = p_contact FOR UPDATE;
  IF EXISTS (SELECT 1 FROM crm.action_cards a WHERE a.shop_id = p_shop AND a.contact_ids @> ARRAY[p_contact])
     OR EXISTS (SELECT 1 FROM crm.appointment ap WHERE ap.shop_id = p_shop AND ap.auto_applied_contact_id = p_contact) THEN
    PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
    RETURN false;
  END IF;
  UPDATE crm.inbound_contact
     SET raw_text = NULL, transcript = NULL, file_key = NULL, structured = NULL,
         counterpart_phone = NULL, sender_label = NULL, erased_at = clock_timestamp(), purge_due_at = NULL,
         lease_until = NULL, next_attempt_at = NULL,
         status = CASE WHEN status IN ('received', 'transcribed') THEN 'failed' ELSE status END,
         filter_reason = CASE WHEN status IN ('received', 'transcribed', 'failed')
                              THEN coalesce(filter_reason, 'judge_failed_expired') ELSE filter_reason END
   WHERE shop_id = p_shop AND id = p_contact AND erased_at IS NULL
  RETURNING trace_id INTO erased_trace;
  IF erased_trace IS NOT NULL THEN
    INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, reason_code, expires_at)
    VALUES (p_shop, erased_trace, 'contact.erased', 'ok', 'system', 'contact', p_contact, p_reason, NULL);
  END IF;
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  RETURN erased_trace IS NOT NULL;
END
$$;
CREATE INDEX appointment_auto_applied_contact ON crm.appointment (shop_id, auto_applied_contact_id)
  WHERE auto_applied_contact_id IS NOT NULL;
-- 넣는 쪽: 근거 연락을 FOR SHARE로 잠근 뒤 말소되지 않았는지 본다. 말소가 먼저 잠갔으면 커밋을 기다렸다가 말소된 줄을 보고 거절하고,
-- 넣기가 먼저 잠갔으면 말소가 기다렸다가 예약을 보고 지우지 않는다. 앱 서버는 연락 줄 잠금 권한이 없어 정의자 함수로 본다.
CREATE FUNCTION crm.appointment_auto_applied_contact_live() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  live boolean;
BEGIN
  PERFORM set_config('app.shop_id', NEW.shop_id::text, true);
  SELECT c.erased_at IS NULL INTO live FROM crm.inbound_contact c
   WHERE c.shop_id = NEW.shop_id AND c.id = NEW.auto_applied_contact_id FOR SHARE;
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  -- 없는 연락은 FK가 23503으로 거절한다.
  IF live IS FALSE THEN
    RAISE EXCEPTION 'auto-applied contact was erased' USING ERRCODE = '23514', CONSTRAINT = 'appointment_auto_applied_contact_live';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.appointment_auto_applied_contact_live() FROM PUBLIC;
CREATE TRIGGER appointment_auto_applied_contact_live BEFORE INSERT ON crm.appointment
  FOR EACH ROW WHEN (NEW.auto_applied_contact_id IS NOT NULL) EXECUTE FUNCTION crm.appointment_auto_applied_contact_live();

-- 2) app_device version·updated_at은 DB가 올린다(다른 기준 정보 표와 같은 트리거).
CREATE TRIGGER app_device_next_version BEFORE UPDATE ON crm.app_device
  FOR EACH ROW EXECUTE FUNCTION crm.bump_m1_reference_version();
REVOKE UPDATE (version, updated_at) ON crm.app_device FROM bv_app;

-- 3) 표 전체 읽기 권한이 이미 있어 칸 권한은 하는 일이 없다(012 bv_ai_executor 예약 읽기, 001 bv_app 매장 읽기).
REVOKE SELECT (naver_booking_key, auto_applied_at, auto_applied_contact_id, guest_name) ON crm.appointment FROM bv_ai_executor;
REVOKE SELECT (naver_confirmed_auto_apply) ON crm.shop FROM bv_app;

-- 4) 개인정보 삭제 요청(v2.6.2 web W12, agent A9). 원장이 /settings/privacy에서 요청하고, 배경 작업이 지운다.
--    request: {"scope": "contact"|"customer"|"shop", "targetId": uuid|null, "reasonCode": ...} — 이름·번호는 넣지 않는다.
--    상태: received → in_progress → done | rejected. 끝난 시각은 finished_at. 같은 요청 열쇠(Idempotency-Key)는 한 건.
ALTER TABLE crm.batch_job DROP CONSTRAINT batch_job_kind_check;
ALTER TABLE crm.batch_job ADD CONSTRAINT batch_job_kind_check CHECK (kind IN ('completion', 'customer_import', 'privacy_deletion'));
ALTER TABLE crm.batch_job DROP CONSTRAINT batch_job_status_check;
ALTER TABLE crm.batch_job ADD CONSTRAINT batch_job_status_check
  CHECK (status IN ('running', 'done', 'received', 'in_progress', 'rejected'));
ALTER TABLE crm.batch_job
  ADD COLUMN request jsonb,
  ADD COLUMN finished_at timestamptz;

CREATE FUNCTION crm.is_privacy_deletion_request(request jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_typeof(request) = 'object'
    AND (SELECT count(*) FROM jsonb_object_keys(request) k WHERE k NOT IN ('scope', 'targetId', 'reasonCode')) = 0
    AND request->>'scope' IN ('contact', 'customer', 'shop')
    AND CASE request->>'scope'
          WHEN 'shop' THEN request->'targetId' IS NULL OR jsonb_typeof(request->'targetId') = 'null'
          ELSE request->>'targetId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        END
    AND (request->'reasonCode' IS NULL OR request->>'reasonCode' IN ('customer_asked', 'wrong_capture', 'leaving_service', 'other'))
$$;

ALTER TABLE crm.batch_job DROP CONSTRAINT batch_job_shape_by_kind;
ALTER TABLE crm.batch_job ADD CONSTRAINT batch_job_shape_by_kind CHECK ((CASE kind
  WHEN 'completion' THEN request_fingerprint IS NOT NULL AND date_scope IS NOT NULL AND snapshot_at IS NOT NULL
    AND file_name IS NULL AND totals IS NULL AND request IS NULL AND finished_at IS NULL AND status IN ('running', 'done')
    AND (status = 'running') = (lease_until IS NOT NULL) AND (status = 'done') = (result IS NOT NULL)
  WHEN 'customer_import' THEN dedupe_key ~ '^[0-9a-f]{64}$' AND file_name IS NOT NULL AND totals IS NOT NULL
    AND result IS NOT NULL AND status = 'done' AND lease_until IS NULL
    AND request_fingerprint IS NULL AND date_scope IS NULL AND snapshot_at IS NULL AND request IS NULL AND finished_at IS NULL
  WHEN 'privacy_deletion' THEN crm.is_privacy_deletion_request(request) AND created_by IS NOT NULL
    AND status IN ('received', 'in_progress', 'done', 'rejected')
    AND (status IN ('done', 'rejected')) = (finished_at IS NOT NULL)
    AND request_fingerprint IS NULL AND date_scope IS NULL AND snapshot_at IS NULL AND file_name IS NULL AND totals IS NULL
    AND lease_until IS NULL AND (result IS NULL OR jsonb_typeof(result) = 'object')
END) IS TRUE);
-- 요청 내용은 넣은 뒤 바꾸지 않는다. 삭제 요청 상태는 앞으로만 간다(received → in_progress → done | rejected), 끝난 요청은 고정(#295 🟡).
CREATE FUNCTION crm.batch_job_request_final() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.request IS DISTINCT FROM OLD.request OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'batch job request is immutable' USING ERRCODE = '23514', CONSTRAINT = 'batch_job_request_final';
  END IF;
  IF OLD.kind = 'privacy_deletion' AND (
       OLD.status IN ('done', 'rejected')
       OR (NEW.status IS DISTINCT FROM OLD.status AND (OLD.status, NEW.status) NOT IN
            (('received', 'in_progress'), ('in_progress', 'done'), ('in_progress', 'rejected')))) THEN
    RAISE EXCEPTION 'privacy deletion status moves forward only' USING ERRCODE = '23514', CONSTRAINT = 'batch_job_privacy_transition';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.batch_job_request_final() FROM PUBLIC;
CREATE TRIGGER batch_job_request_final BEFORE UPDATE ON crm.batch_job
  FOR EACH ROW EXECUTE FUNCTION crm.batch_job_request_final();
-- 매장 범위 안에서 같은 대상의 처리 중 요청은 하나.
CREATE UNIQUE INDEX batch_job_one_open_privacy_deletion ON crm.batch_job
  (shop_id, (request->>'scope'), (coalesce(request->>'targetId', '')))
  WHERE kind = 'privacy_deletion' AND status IN ('received', 'in_progress');
CREATE INDEX batch_job_privacy_deletion_open ON crm.batch_job (created_at) WHERE kind = 'privacy_deletion' AND status IN ('received', 'in_progress');

-- 원장(bv_app): 요청 넣기·읽기만. 상태는 못 바꾼다(048의 일괄 승인 고치기 정책이 completion만 허용).
GRANT INSERT (request) ON crm.batch_job TO bv_app;
CREATE POLICY app_insert_privacy_received ON crm.batch_job AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind <> 'privacy_deletion' OR status = 'received');
-- 배경 작업(bv_system): 열린 삭제 요청을 매장 범위 없이 찾고, 매장 범위로 상태를 넘긴다.
GRANT SELECT ON crm.batch_job TO bv_system;
GRANT UPDATE (status, result, finished_at) ON crm.batch_job TO bv_system;
CREATE POLICY system_privacy_scan ON crm.batch_job FOR SELECT TO bv_system
  USING (kind = 'privacy_deletion' AND status IN ('received', 'in_progress'));
CREATE POLICY system_privacy_only ON crm.batch_job AS RESTRICTIVE FOR UPDATE TO bv_system
  USING (kind = 'privacy_deletion') WITH CHECK (kind = 'privacy_deletion');
CREATE POLICY system_privacy_read_only ON crm.batch_job AS RESTRICTIVE FOR SELECT TO bv_system
  USING (kind = 'privacy_deletion');
-- 감독(bv_ops): 가져오기에 더해 삭제 요청 처리 현황을 본다(요청에는 id·코드뿐).
DROP POLICY ops_imports_only ON crm.batch_job;
CREATE POLICY ops_imports_only ON crm.batch_job AS RESTRICTIVE FOR SELECT TO bv_ops
  USING (kind IN ('customer_import', 'privacy_deletion'));
DROP POLICY supervisor_read ON crm.batch_job;
CREATE POLICY supervisor_read ON crm.batch_job FOR SELECT TO bv_ops USING (kind IN ('customer_import', 'privacy_deletion'));
