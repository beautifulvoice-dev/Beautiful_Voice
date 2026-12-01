-- S7 CSV 장부 가져오기(rev.3.1 §9, 설계 2026-11-30 S7 D3·D10).
-- 같은 매장에 같은 파일(SHA-256)을 두 번 가져오지 않게 파일 지문을 남긴다. 요청 멱등키는 "같은 요청 재전송"만 막고,
-- 번호 없는 고객은 번호 충돌로도 막히지 않아 파일 단위 기록이 필요하다.
-- 파일 원본·고객 이름·번호는 저장하지 않는다. report에는 줄 번호·상태·이유 코드만(개인정보 최소 보관, 절대 규칙 8).
CREATE TABLE crm.customer_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name text NOT NULL CHECK (btrim(file_name) <> '' AND char_length(file_name) <= 200),
  totals jsonb NOT NULL CHECK (jsonb_typeof(totals) = 'object'),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, file_sha256)
);

-- 매장 격리와 역할(016 customer_notes와 같은 방식): 앱은 자기 매장, 운영 감독은 모든 매장 읽기만.
-- AI 실행기는 가져오기 기록을 볼 일이 없어 권한을 주지 않는다. 기록은 고치거나 지우지 않는다(INSERT·SELECT만).
ALTER TABLE crm.customer_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.customer_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.customer_imports
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
CREATE POLICY supervisor_read ON crm.customer_imports FOR SELECT TO bv_ops USING (true);

GRANT SELECT ON crm.customer_imports TO bv_app, bv_ops;
GRANT INSERT (shop_id, file_sha256, file_name, totals, report, created_by) ON crm.customer_imports TO bv_app;
