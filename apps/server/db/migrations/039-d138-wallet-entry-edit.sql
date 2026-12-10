-- D-138 지갑 거래 고치기·지움 표시(M6-R16). 원장이 웹에서 잘못 넣은 거래의 금액·메모·같은 부호 종류를 고치거나 지움 표시한다.
-- 변경 전후 값은 여기(지갑 쪽)에 기한 없이 남긴다 — 행동 기록은 참조만 담고 90일 뒤 지워진다.

-- 거래 하나를 고치거나 지울 때마다 한 줄. 고치지 않는다(INSERT·SELECT 권한만).
CREATE TABLE crm.wallet_entry_revision (
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  entry_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  kind text NOT NULL CHECK (kind IN ('edit', 'void')),
  -- 종류·부호 있는 변화량·메모·version. 이름·번호는 담지 않는다.
  before_json jsonb NOT NULL,
  after_json jsonb NOT NULL,
  -- 금액·횟수·종류를 바꿨거나 지웠나(D-156). 메모만 고친 줄은 거짓 — 차감취소 막힘과 사후 문자 정리에서 세지 않는다.
  value_changed boolean GENERATED ALWAYS AS
    (kind = 'void' OR (before_json - ARRAY['memo', 'version']) <> (after_json - ARRAY['memo', 'version'])) STORED,
  actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (shop_id, entry_id, seq),
  -- 매장 포함 FK라 다른 매장 거래를 가리킬 수 없다(017과 같은 방식).
  CONSTRAINT wallet_entry_revision_entry_fk FOREIGN KEY (shop_id, entry_id) REFERENCES crm.wallet_entry (shop_id, id)
);

ALTER TABLE crm.wallet_entry_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.wallet_entry_revision FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.wallet_entry_revision
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
CREATE POLICY supervisor_read ON crm.wallet_entry_revision FOR SELECT TO bv_ops USING (true);

-- AI 실행기(bv_ai_executor)에는 아무것도 주지 않는다 — AI는 기존 거래를 고치거나 지우지 못한다(절대 규칙 3).
GRANT SELECT, INSERT ON crm.wallet_entry_revision TO bv_app;
GRANT SELECT ON crm.wallet_entry_revision TO bv_ops;
-- 발송기(bv_system)는 "그 회차 차감의 값을 고쳤거나 지웠나"만 본다(D-151·D-156). 값(before·after)은 못 읽는다.
GRANT SELECT (id) ON crm.wallet_entry TO bv_system;
GRANT SELECT (shop_id, entry_id, value_changed) ON crm.wallet_entry_revision TO bv_system;

-- 앱 역할: 고치기에 필요한 칸만. 고객·단위·횟수권·예약 연결은 못 바꾼다(지우고 새로). version·시각은 트리거가 올린다.
GRANT UPDATE (label, signed_delta, memo, deleted_at, deleted_by, before_delete_snapshot_json) ON crm.wallet_entry TO bv_app;
-- 지운 거래는 앱이 다시 고치거나 되살리지 못한다(되살리기는 범위 밖). WITH CHECK (true): 지움 표시 자체는 지나가야 한다.
CREATE POLICY app_update_live_only ON crm.wallet_entry AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (deleted_at IS NULL) WITH CHECK (true);
