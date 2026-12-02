-- S10 완료 카드 일괄 승인(all_ready) 진행 기록.
-- 일괄 승인은 카드마다 따로 커밋하므로 한 트랜잭션 멱등 저장(idempotency_key)을 쓸 수 없다.
-- 요청 시각에 후보·순서를 고정하고, 항목 결과를 승인 쓰기와 같은 트랜잭션에 남겨 같은 키로 이어서 처리한다.

ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_shop_id_id_key UNIQUE (shop_id, id);

CREATE TABLE crm.completion_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  idempotency_key text NOT NULL CHECK (btrim(idempotency_key) <> ''),
  request_fingerprint text NOT NULL,
  date_scope text NOT NULL CHECK (date_scope IN ('today', 'any')),
  snapshot_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  -- 처리 중인 요청이 잡고 있는 기한. 지나면 같은 키의 재요청이 이어받는다.
  lease_until timestamptz,
  response_body jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, idempotency_key),
  UNIQUE (shop_id, id),
  CHECK ((status = 'running') = (lease_until IS NOT NULL)),
  CHECK ((status = 'done') = (response_body IS NOT NULL))
);

CREATE TABLE crm.completion_batch_items (
  shop_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  card_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  card_version integer NOT NULL CHECK (card_version >= 1),
  result_code text CHECK (result_code IN ('queued', 'completed_without_sms', 'IN_PROGRESS', 'NEGATIVE_BALANCE',
    'MISSING_INFO', 'INSTRUMENT_CHANGED', 'AMOUNT_CHANGED', 'NEEDS_CHOICE', 'TARGET_CHANGED', 'NOT_PENDING', 'STOPPED_BY_LIMIT')),
  processed_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (shop_id, batch_id, card_id),
  UNIQUE (shop_id, batch_id, seq),
  CHECK ((result_code IS NULL) = (processed_at IS NULL)),
  FOREIGN KEY (shop_id, batch_id) REFERENCES crm.completion_batches (shop_id, id),
  FOREIGN KEY (shop_id, card_id) REFERENCES crm.action_cards (shop_id, id)
);

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['completion_batches', 'completion_batch_items'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY shop_scope ON crm.%I
       USING (shop_id = nullif(current_setting(''app.shop_id'', true), '''')::uuid)
       WITH CHECK (shop_id = nullif(current_setting(''app.shop_id'', true), '''')::uuid)',
      table_name
    );
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON crm.%I
       FOR EACH ROW EXECUTE FUNCTION crm.bump_m1_reference_version()',
      table_name || '_next_version', table_name
    );
  END LOOP;
END
$$;

-- 결과가 정해진 항목은 바꾸지 않는다(항목별 실행은 한 번).
CREATE FUNCTION crm.freeze_batch_item_result() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.result_code IS NOT NULL THEN
    RAISE EXCEPTION 'A batch item result is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.freeze_batch_item_result() FROM PUBLIC;
CREATE TRIGGER freeze_batch_item_result BEFORE UPDATE ON crm.completion_batch_items
  FOR EACH ROW EXECUTE FUNCTION crm.freeze_batch_item_result();

GRANT SELECT ON crm.completion_batches, crm.completion_batch_items TO bv_app;
GRANT INSERT (shop_id, idempotency_key, request_fingerprint, date_scope, snapshot_at, lease_until)
  ON crm.completion_batches TO bv_app;
GRANT UPDATE (status, lease_until, response_body) ON crm.completion_batches TO bv_app;
GRANT INSERT (shop_id, batch_id, card_id, seq, card_version) ON crm.completion_batch_items TO bv_app;
GRANT UPDATE (result_code, processed_at) ON crm.completion_batch_items TO bv_app;
