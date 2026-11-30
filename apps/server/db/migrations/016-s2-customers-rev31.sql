-- S2 고객 rev.3.1(명세 §4.1, BEA-227) — 1매장 1번호 1고객, 수신 거부, 동네, 누적 기록.
-- 007은 고치지 않는다. migrate.cjs가 한 트랜잭션으로 돌리므로 어느 단계에서 실패해도 전부 되돌아간다.
-- 강제 RLS는 테이블 소유자에게도 걸린다 — 전 매장 행을 검사·이전하는 동안만 끄고 끝에서 다시 켠다(009·015와 같은 방식).
ALTER TABLE crm.customer NO FORCE ROW LEVEL SECURITY;

-- 1. 바꾸기 전에 기존 번호를 검사하고, 하나라도 걸리면 원본을 그대로 둔 채 멈춘다. 조용히 고치지 않는다(손으로 정리 뒤 다시 실행).
--    - 빈 문자열 번호
--    - 정규화 안 된 번호: 고객 입력 규칙(@bv/customers normalizePhone)처럼 숫자만 남기고 "+82"는 국가번호를 떼고 0을 붙인 값과
--      저장된 값이 다른 번호(예: "+82 10 0000 1111", "010-0000-1111"). 그대로 두면 API의 정규화된 번호로 찾을 수 없다(#103 리뷰).
--    - 정규화하면 같은 매장에서 같아지는 번호(숨김 고객 포함 — 숨김 고객 번호로 새로 등록하면 [복구]를 안내해야 하므로)
DO $$
DECLARE
  duplicate_groups bigint;
  empty_phones bigint;
  unnormalized_phones bigint;
BEGIN
  CREATE TEMP TABLE customer_phone_check ON COMMIT DROP AS
    SELECT shop_id, phone,
           CASE WHEN btrim(phone) LIKE '+%' THEN
                  (SELECT CASE WHEN d LIKE '0%' THEN d ELSE '0' || d END
                     FROM (SELECT CASE WHEN digits LIKE '82%' THEN substr(digits, 3) ELSE digits END AS d) AS stripped)
                ELSE digits END AS normalized
      FROM (SELECT shop_id, phone, regexp_replace(phone, '[^0-9]', '', 'g') AS digits
              FROM crm.customer WHERE phone IS NOT NULL AND phone <> '') AS raw;
  SELECT count(*) INTO empty_phones FROM crm.customer WHERE phone = '';
  SELECT count(*) INTO unnormalized_phones FROM customer_phone_check WHERE phone <> normalized;
  SELECT count(*) INTO duplicate_groups FROM (
    SELECT 1 FROM customer_phone_check GROUP BY shop_id, normalized HAVING count(*) > 1
  ) AS groups;
  IF duplicate_groups > 0 OR empty_phones > 0 OR unnormalized_phones > 0 THEN
    RAISE EXCEPTION 'customer phone conflict: % duplicate phone groups, % empty phones, % unnormalized phones (fix them and rerun)',
      duplicate_groups, empty_phones, unnormalized_phones USING ERRCODE = '23505';
  END IF;
END
$$;

-- 2. 1매장 1번호 1고객. 번호 없는 고객(NULL)은 여러 명 가능, 다른 매장끼리는 독립.
ALTER TABLE crm.customer ADD CONSTRAINT customer_phone_not_empty CHECK (phone IS NULL OR phone <> '');
CREATE UNIQUE INDEX customer_shop_phone_key ON crm.customer (shop_id, phone) WHERE phone IS NOT NULL;

-- 3. 수신 거부·동네 칸, CSV 등록 출처.
--    ASSUMPTION: M1의 address는 화면에서 "거주지"로 받던 값이라 neighborhood로 복사한다. address 칸은 지우지 않는다.
--    이전이 고객 수정으로 보이지 않게 이 UPDATE 동안만 version 트리거를 끈다(version·updated_at 그대로).
ALTER TABLE crm.customer
  ADD COLUMN neighborhood text,
  ADD COLUMN sms_opt_out boolean NOT NULL DEFAULT false;
ALTER TABLE crm.customer DISABLE TRIGGER customer_next_version;
UPDATE crm.customer SET neighborhood = nullif(btrim(address), '') WHERE address IS NOT NULL;
ALTER TABLE crm.customer ENABLE TRIGGER customer_next_version;
ALTER TABLE crm.customer DROP CONSTRAINT customer_created_source_check;
ALTER TABLE crm.customer ADD CONSTRAINT customer_created_source_check
  CHECK (created_source IN ('manual', 'voice_task', 'onboarding', 'csv_import'));

-- 4. 누적 기록 — 쓰기만 한다. 고치기·지우기 없음(원본 불변). 고객 한 명에 여러 줄이라 따로 둔다(고객 수정 version과 부딪히지 않음).
--    migrated: M1 특이사항 한 칸에서 옮겨 온 기록. created_by: 쓴 원장의 user_id(M1에 사용자 표가 없어 FK 없음).
CREATE TABLE crm.customer_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  customer_id uuid NOT NULL,
  content text NOT NULL CHECK (content ~ '[^[:space:]]'),
  created_source text NOT NULL DEFAULT 'manual'
    CHECK (created_source IN ('manual', 'voice_task', 'csv_import', 'migrated')),
  created_by uuid,
  source_recording_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT customer_notes_customer_fk FOREIGN KEY (shop_id, customer_id) REFERENCES crm.customer (shop_id, id)
);
CREATE INDEX customer_notes_by_customer ON crm.customer_notes (shop_id, customer_id, created_at DESC, id DESC);

-- 5. M1 특이사항 한 칸 → 첫 기록. 시각은 그 고객의 마지막 수정 시각.
--    ASSUMPTION(D7): 옛 notes 칸은 Sprint 2까지 남겨 두고 서버가 더는 읽지 않게 바꾼 뒤 지운다.
INSERT INTO crm.customer_notes (shop_id, customer_id, content, created_source, created_at)
SELECT shop_id, id, btrim(notes), 'migrated', updated_at
  FROM crm.customer
 WHERE notes IS NOT NULL AND notes ~ '[^[:space:]]';

ALTER TABLE crm.customer FORCE ROW LEVEL SECURITY;

-- 6. 매장 격리와 역할. 007·012·017과 같은 방식: 앱은 자기 매장, AI 실행기는 배정 매장 읽기만, 운영 감독은 모든 매장 읽기만.
ALTER TABLE crm.customer_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.customer_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.customer_notes
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
CREATE POLICY ai_shop_read ON crm.customer_notes FOR SELECT TO bv_ai_executor
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
CREATE POLICY supervisor_read ON crm.customer_notes FOR SELECT TO bv_ops USING (true);

GRANT SELECT ON crm.customer_notes TO bv_app, bv_ai_executor, bv_ops;
GRANT INSERT (shop_id, customer_id, content, created_source, created_by) ON crm.customer_notes TO bv_app;
GRANT INSERT (neighborhood, sms_opt_out), UPDATE (neighborhood, sms_opt_out) ON crm.customer TO bv_app;
