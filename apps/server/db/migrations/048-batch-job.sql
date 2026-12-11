-- DB 정리(ADR-0010): 한 번 돌리고 결과 보고서를 남기는 작업 기록 둘을 공통 작업 표 crm.batch_job 하나로 모은다.
--   completion_batches(S10 일괄 승인, 024) + customer_imports(S7 장부 가져오기, 020) → batch_job(kind로 구분).
-- 일괄 승인 항목(completion_batch_items)은 카드마다 따로 커밋·결과 고정이 필요해 그대로 두고 FK만 새 표로 옮긴다.
-- 행 id는 그대로 옮긴다(API가 내려준 가져오기 id·일괄 승인 진행 기록이 그대로 이어진다).
CREATE TABLE crm.batch_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  kind text NOT NULL CHECK (kind IN ('completion', 'customer_import')),
  -- 같은 작업을 두 번 하지 않는 열쇠: 일괄 승인은 Idempotency-Key, 가져오기는 파일 지문(SHA-256).
  dedupe_key text NOT NULL CHECK (btrim(dedupe_key) <> ''),
  request_fingerprint text,
  date_scope text CHECK (date_scope IN ('today', 'any')),
  snapshot_at timestamptz,
  file_name text CHECK (btrim(file_name) <> '' AND char_length(file_name) <= 200),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  -- 처리 중인 일괄 승인이 잡고 있는 기한. 지나면 같은 키의 재요청이 이어받는다.
  lease_until timestamptz,
  totals jsonb CHECK (totals IS NULL OR jsonb_typeof(totals) = 'object'),
  -- 결과 보고서: 일괄 승인 응답 본문 / 가져오기 보고서(줄 번호·상태·이유 코드만, 이름·번호 없음).
  result jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  created_by uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, kind, dedupe_key),
  UNIQUE (shop_id, id),
  CONSTRAINT batch_job_shape_by_kind CHECK ((CASE kind
    WHEN 'completion' THEN request_fingerprint IS NOT NULL AND date_scope IS NOT NULL AND snapshot_at IS NOT NULL
      AND file_name IS NULL AND totals IS NULL
      AND (status = 'running') = (lease_until IS NOT NULL) AND (status = 'done') = (result IS NOT NULL)
    WHEN 'customer_import' THEN dedupe_key ~ '^[0-9a-f]{64}$' AND file_name IS NOT NULL AND totals IS NOT NULL
      AND result IS NOT NULL AND status = 'done' AND lease_until IS NULL
      AND request_fingerprint IS NULL AND date_scope IS NULL AND snapshot_at IS NULL
  END) IS TRUE)
);

ALTER TABLE crm.batch_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.batch_job FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.batch_job
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
-- 운영 감독은 가져오기 기록만 읽는다(020과 같음). 일괄 승인 기록은 보지 않던 그대로다.
CREATE POLICY supervisor_read ON crm.batch_job FOR SELECT TO bv_ops USING (kind = 'customer_import');
-- shop_scope는 역할을 가리지 않아 운영 연결이 app.shop_id를 두면(action-trace) 일괄 승인 기록(result에 고객 이름)까지 읽힌다.
-- 024에서 운영 역할은 일괄 승인 표 권한이 없었으므로 제한 정책으로 그대로 막는다(#261 리뷰).
CREATE POLICY ops_imports_only ON crm.batch_job AS RESTRICTIVE FOR SELECT TO bv_ops USING (kind = 'customer_import');
-- 가져오기 기록은 고치지 않는다(020: INSERT·SELECT만). 앱의 고치기는 일괄 승인 진행 기록에만.
CREATE POLICY app_update_completion_only ON crm.batch_job AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (kind = 'completion') WITH CHECK (kind = 'completion');
CREATE TRIGGER batch_job_next_version BEFORE UPDATE ON crm.batch_job
  FOR EACH ROW EXECUTE FUNCTION crm.bump_m1_reference_version();

GRANT SELECT ON crm.batch_job TO bv_app, bv_ops;
GRANT INSERT (shop_id, kind, dedupe_key, request_fingerprint, date_scope, snapshot_at, file_name, status, lease_until,
  totals, result, created_by) ON crm.batch_job TO bv_app;
GRANT UPDATE (status, lease_until, result) ON crm.batch_job TO bv_app;

-- 옮기기(강제 RLS는 소유자에게도 걸려 잠깐 끈다). 건수가 다르면 멈춘다.
ALTER TABLE crm.batch_job NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.completion_batches NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.customer_imports NO FORCE ROW LEVEL SECURITY;
INSERT INTO crm.batch_job (id, shop_id, kind, dedupe_key, request_fingerprint, date_scope, snapshot_at, status, lease_until,
  result, version, created_at, updated_at)
SELECT id, shop_id, 'completion', idempotency_key, request_fingerprint, date_scope, snapshot_at, status, lease_until,
  response_body, version, created_at, updated_at FROM crm.completion_batches;
INSERT INTO crm.batch_job (id, shop_id, kind, dedupe_key, file_name, status, totals, result, created_by, created_at, updated_at)
SELECT id, shop_id, 'customer_import', file_sha256, file_name, 'done', totals, report, created_by, created_at, created_at
  FROM crm.customer_imports;
DO $$
BEGIN
  IF (SELECT count(*) FROM crm.batch_job) <> (SELECT count(*) FROM crm.completion_batches) + (SELECT count(*) FROM crm.customer_imports) THEN
    RAISE EXCEPTION 'batch_job copy count mismatch' USING ERRCODE = '23514';
  END IF;
END
$$;
ALTER TABLE crm.batch_job FORCE ROW LEVEL SECURITY;

-- 일괄 승인 항목의 FK를 새 표로. 항목은 일괄 승인 작업에만 붙는다(kind는 서버가 지킨다).
ALTER TABLE crm.completion_batch_items DROP CONSTRAINT completion_batch_items_shop_id_batch_id_fkey;
ALTER TABLE crm.completion_batch_items ADD CONSTRAINT completion_batch_items_job_fkey
  FOREIGN KEY (shop_id, batch_id) REFERENCES crm.batch_job (shop_id, id);

DROP TABLE crm.completion_batches;
DROP TABLE crm.customer_imports;
