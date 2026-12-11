-- DB 정리(ADR-0010) 7단계: 예약 이력(appointment_m1_event)·지갑 고친 내역(wallet_entry_revision)을 event_log로 옮긴다.
-- 052(#262, detail 칸) 위에 쌓는다. 두 기록 모두 영구 보관(expires_at NULL)이다.
--
-- 예약 이력: event_type 'appointment_history', result_code = created·updated·status_changed, target = 예약,
--           detail = {version, before, after}. 예약 행이 바뀔 때 트리거(정의자)가 쓴다 — 앱은 직접 못 쓴다(013과 같다).
-- 지갑 고친 내역: event_type 'wallet_revision', result_code = edit·void, target = 거래,
--           detail = {seq, before, after, actor_id}. 금액·횟수·종류를 바꿨나(value_changed, D-156)는 계산 칸으로 둔다.
-- 옛 표의 매장 포함 FK(거래 → wallet_entry)는 event_log에 둘 수 없어, 넣을 때 같은 매장 거래가 있는지 트리거가 본다(23503, #263 리뷰).
-- 거래는 지우지 않고(deleted_at) 표시만 하므로 나중에 대상이 사라지지 않는다.

-- 1) detail 모양: 종류별로 검사한다(052의 동의 검사를 넓힌다).
ALTER TABLE crm.event_log DROP CONSTRAINT event_log_detail_consent_only;
ALTER TABLE crm.event_log ADD CONSTRAINT event_log_detail_by_type CHECK (
  CASE event_type
  WHEN 'owner_consent' THEN
    jsonb_typeof(detail) = 'object' AND jsonb_typeof(detail->'version') = 'string' AND jsonb_typeof(detail->'text') = 'string'
    AND btrim(detail->>'version') <> '' AND btrim(detail->>'text') <> ''
    AND expires_at IS NULL AND actor IN ('owner', 'operator')
  WHEN 'appointment_history' THEN
    jsonb_typeof(detail) = 'object' AND jsonb_typeof(detail->'version') = 'number' AND (detail->>'version')::numeric >= 1
    AND jsonb_typeof(detail->'after') = 'object' AND jsonb_typeof(detail->'before') IN ('object', 'null')
    AND result_code IN ('created', 'updated', 'status_changed') AND target_kind = 'appointment' AND expires_at IS NULL
  WHEN 'wallet_revision' THEN
    jsonb_typeof(detail) = 'object' AND jsonb_typeof(detail->'seq') = 'number' AND (detail->>'seq')::numeric >= 1
    AND jsonb_typeof(detail->'before') = 'object' AND jsonb_typeof(detail->'after') = 'object'
    AND coalesce(detail->>'actor_id', '') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND result_code IN ('edit', 'void') AND target_kind = 'wallet_entry' AND expires_at IS NULL
  ELSE detail IS NULL END IS TRUE
);
-- 예약 하나의 판마다 한 줄, 거래 하나의 고침 순서마다 한 줄(옛 PK).
CREATE UNIQUE INDEX event_log_appointment_history ON crm.event_log (shop_id, target_id, ((detail->>'version')::integer))
  WHERE event_type = 'appointment_history';
CREATE UNIQUE INDEX event_log_wallet_revision ON crm.event_log (shop_id, target_id, ((detail->>'seq')::integer))
  WHERE event_type = 'wallet_revision';

-- 금액·횟수·종류를 바꿨거나 지웠나(D-156). 메모만 고친 줄은 거짓. 지갑 내역이 아니면 NULL.
ALTER TABLE crm.event_log ADD COLUMN value_changed boolean GENERATED ALWAYS AS (
  CASE WHEN event_type = 'wallet_revision' THEN
    result_code = 'void' OR (detail->'before') - ARRAY['memo', 'version'] <> (detail->'after') - ARRAY['memo', 'version']
  END) STORED;

-- 2) 권한. 앱은 지갑 내역을 원장 이름(owner)으로만, 영구 보관으로만 남긴다. 예약 이력은 트리거만 쓴다.
DROP POLICY app_consent_as_owner ON crm.event_log;
CREATE POLICY app_permanent_rows ON crm.event_log AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK ((event_type IN ('owner_consent', 'wallet_revision')) = (expires_at IS NULL)
    AND (event_type NOT IN ('owner_consent', 'wallet_revision') OR actor = 'owner')
    AND (expires_at IS NULL OR expires_at <= clock_timestamp() + interval '90 days'));
-- 발송기(bv_system)는 "그 회차 차감의 값을 고쳤거나 지웠나"만 본다(039와 같다). 값(detail)은 못 읽는다.
GRANT SELECT (value_changed) ON crm.event_log TO bv_system;
-- 운영 조회(bv_ops)는 039·013처럼 모든 매장의 예약 이력·지갑 내역을 읽는다.
GRANT SELECT (detail, value_changed, expires_at) ON crm.event_log TO bv_ops;
CREATE POLICY supervisor_history ON crm.event_log FOR SELECT TO bv_ops
  USING (event_type IN ('appointment_history', 'wallet_revision'));

-- 예약 이력 트리거(정의자 = 마이그레이션 역할)는 매장 범위 설정 없이도 쓴다(013 record_history와 같다).
CREATE POLICY record_history ON crm.event_log FOR INSERT TO CURRENT_USER
  WITH CHECK (event_type = 'appointment_history');

-- 3) 옮기기. 정의자도 FORCE RLS를 받으므로 잠시 끈다(같은 트랜잭션).
ALTER TABLE crm.event_log NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.appointment_m1_event NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.wallet_entry_revision NO FORCE ROW LEVEL SECURITY;

INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, recorded_at, expires_at, detail)
SELECT shop_id, gen_random_uuid(), 'appointment_history', event_type, 'system', 'appointment', appointment_id, recorded_at, NULL,
       jsonb_build_object('version', version, 'before', before_change, 'after', after_change)
  FROM crm.appointment_m1_event;

INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, recorded_at, expires_at, detail)
SELECT shop_id, gen_random_uuid(), 'wallet_revision', kind, 'owner', 'wallet_entry', entry_id, created_at, NULL,
       jsonb_build_object('seq', seq, 'before', before_json, 'after', after_json, 'actor_id', actor_id)
  FROM crm.wallet_entry_revision;

DO $$
DECLARE
  history_before integer; history_after integer; revision_before integer; revision_after integer; changed_before integer; changed_after integer;
BEGIN
  SELECT count(*) INTO history_before FROM crm.appointment_m1_event;
  SELECT count(*) INTO history_after FROM crm.event_log WHERE event_type = 'appointment_history';
  SELECT count(*), count(*) FILTER (WHERE value_changed) INTO revision_before, changed_before FROM crm.wallet_entry_revision;
  SELECT count(*), count(*) FILTER (WHERE value_changed) INTO revision_after, changed_after FROM crm.event_log WHERE event_type = 'wallet_revision';
  IF history_before <> history_after OR revision_before <> revision_after OR changed_before <> changed_after THEN
    RAISE EXCEPTION '053 옮기기 건수 불일치: 예약 이력 % → %, 지갑 내역 % → %, 값 바뀐 내역 % → %',
      history_before, history_after, revision_before, revision_after, changed_before, changed_after;
  END IF;
END
$$;

ALTER TABLE crm.event_log FORCE ROW LEVEL SECURITY;

-- 4) 예약 이력 트리거: event_log에 쓴다. 판정(언제 쓰는지, 어떤 종류인지)은 013과 같다.
CREATE OR REPLACE FUNCTION crm.record_appointment_m1_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  history_type text := 'created';
  before_change jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.version = NEW.version THEN RETURN NEW; END IF;
    history_type := CASE WHEN OLD.status IS DISTINCT FROM NEW.status THEN 'status_changed' ELSE 'updated' END;
    before_change := to_jsonb(OLD) - 'occupied';
  END IF;

  INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, expires_at, detail)
  VALUES (NEW.shop_id, gen_random_uuid(), 'appointment_history', history_type, 'system', 'appointment', NEW.id, NULL,
          jsonb_build_object('version', NEW.version, 'before', before_change, 'after', to_jsonb(NEW) - 'occupied'));
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.record_appointment_m1_event() FROM PUBLIC;

-- 5) 지갑 내역의 대상 거래 검사(옛 복합 FK 대신). 정의자로 돌아 RLS와 상관없이 같은 매장·같은 id만 찾는다.
CREATE FUNCTION crm.check_wallet_revision_target() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.wallet_entry WHERE shop_id = NEW.shop_id AND id = NEW.target_id) THEN
    RAISE EXCEPTION 'wallet revision must point to a wallet entry of the same shop' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.check_wallet_revision_target() FROM PUBLIC;
CREATE TRIGGER event_log_wallet_revision_target BEFORE INSERT ON crm.event_log
  FOR EACH ROW WHEN (NEW.event_type = 'wallet_revision') EXECUTE FUNCTION crm.check_wallet_revision_target();

DROP TABLE crm.appointment_m1_event;
DROP TABLE crm.wallet_entry_revision;
