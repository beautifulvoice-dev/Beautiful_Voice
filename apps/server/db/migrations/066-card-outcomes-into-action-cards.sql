-- ADR-0010 데모 전 단계: 카드 결과(035 card_outcomes)를 카드 줄(action_cards)의 outcome_* 칸으로 합친다. 업무 표 23 → 22.
-- 카드마다 결과는 하나였으므로(PK shop_id, card_id) 카드 줄에 그대로 들어간다. card_kind는 카드 종류에서 나온다.
-- 지키던 규칙은 그대로 옮긴다: 수락만 값 넷, 그대로/고쳐서와 고친 칸 일치, 받은 연락 카드는 채널, 결과는 고치지 않음,
-- 3초 실행 취소한 치움만(1분 안) 지울 수 있음. 읽는 쪽(집계·테스트)을 위해 같은 이름의 읽기 전용 뷰를 남긴다.

ALTER TABLE crm.action_cards
  ADD COLUMN outcome text CHECK (outcome IN ('accepted_as_is', 'accepted_edited', 'dismissed', 'expired', 'superseded')),
  ADD COLUMN outcome_actor text CHECK (outcome_actor IN ('owner', 'system', 'agent', 'operator')),
  ADD COLUMN outcome_channel crm.source_channel,
  ADD COLUMN outcome_seen_version integer CHECK (outcome_seen_version >= 1),
  ADD COLUMN outcome_initial_fields jsonb CHECK (crm.is_card_fields(outcome_initial_fields)),
  ADD COLUMN outcome_seen_fields jsonb CHECK (crm.is_card_fields(outcome_seen_fields)),
  ADD COLUMN outcome_final_fields jsonb CHECK (crm.is_card_fields(outcome_final_fields)),
  ADD COLUMN outcome_edited_fields text[] CHECK (outcome_edited_fields <@ ARRAY['customer', 'date', 'time', 'duration', 'menu']),
  ADD COLUMN outcome_edited_vs_initial text[]
    CHECK (outcome_edited_vs_initial <@ ARRAY['customer', 'date', 'time', 'duration', 'menu']),
  ADD COLUMN outcome_final_ref jsonb CHECK (crm.is_action_log_ref(outcome_final_ref)),
  ADD COLUMN outcome_decided_at timestamptz,
  -- 수락률을 세는 카드만 결과를 갖는다(완료·후속·고르기·명령 승인 카드는 결과 정의가 따로 없다).
  ADD CONSTRAINT action_cards_outcome_kind CHECK (outcome IS NULL
    OR kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link')),
  ADD CONSTRAINT action_cards_outcome_pair CHECK (
    (outcome IS NULL) = (outcome_actor IS NULL) AND (outcome IS NULL) = (outcome_decided_at IS NULL)),
  ADD CONSTRAINT action_cards_outcome_accepted_values CHECK (CASE
    WHEN outcome IN ('accepted_as_is', 'accepted_edited') THEN num_nulls(outcome_seen_version, outcome_initial_fields,
      outcome_seen_fields, outcome_final_fields, outcome_edited_fields, outcome_edited_vs_initial, outcome_final_ref) = 0
    ELSE num_nonnulls(outcome_seen_version, outcome_initial_fields, outcome_seen_fields, outcome_final_fields,
      outcome_edited_fields, outcome_edited_vs_initial, outcome_final_ref) = 0
  END),
  ADD CONSTRAINT action_cards_outcome_edited_matches CHECK (outcome IS NULL
    OR outcome NOT IN ('accepted_as_is', 'accepted_edited')
    OR (outcome = 'accepted_as_is') = (cardinality(outcome_edited_fields) = 0)),
  ADD CONSTRAINT action_cards_outcome_channel CHECK (outcome IS NULL OR contact_id IS NULL OR outcome_channel IS NOT NULL);

-- 결과는 한 번 남기면 고치지 않는다. 예외 하나: 1분 안의 치움은 실행 취소로 지운다(3초는 앱이 지킨다, ST-M12-8).
CREATE FUNCTION crm.action_cards_outcome_final() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.outcome IS NULL OR (NEW.outcome, NEW.outcome_actor, NEW.outcome_channel, NEW.outcome_seen_version,
      NEW.outcome_initial_fields, NEW.outcome_seen_fields, NEW.outcome_final_fields, NEW.outcome_edited_fields,
      NEW.outcome_edited_vs_initial, NEW.outcome_final_ref, NEW.outcome_decided_at)
    IS NOT DISTINCT FROM (OLD.outcome, OLD.outcome_actor, OLD.outcome_channel, OLD.outcome_seen_version,
      OLD.outcome_initial_fields, OLD.outcome_seen_fields, OLD.outcome_final_fields, OLD.outcome_edited_fields,
      OLD.outcome_edited_vs_initial, OLD.outcome_final_ref, OLD.outcome_decided_at) THEN
    RETURN NEW;
  END IF;
  IF OLD.outcome = 'dismissed' AND NEW.outcome IS NULL AND OLD.outcome_decided_at > clock_timestamp() - interval '1 minute' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'card outcome is final' USING ERRCODE = '23514', CONSTRAINT = 'action_cards_outcome_final';
END
$$;
REVOKE ALL ON FUNCTION crm.action_cards_outcome_final() FROM PUBLIC;
CREATE TRIGGER action_cards_outcome_final BEFORE UPDATE OF outcome, outcome_actor, outcome_channel, outcome_seen_version,
  outcome_initial_fields, outcome_seen_fields, outcome_final_fields, outcome_edited_fields, outcome_edited_vs_initial,
  outcome_final_ref, outcome_decided_at ON crm.action_cards
  FOR EACH ROW EXECUTE FUNCTION crm.action_cards_outcome_final();

-- 옮겨 넣기. 결과는 늘 카드와 같은 트랜잭션에서 남겼으므로 카드 없는 결과는 있으면 안 된다 — 있으면 멈춘다(자료를 조용히 버리지 않음).
ALTER TABLE crm.action_cards NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.card_outcomes NO FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm.card_outcomes o
              WHERE NOT EXISTS (SELECT 1 FROM crm.action_cards a WHERE a.shop_id = o.shop_id AND a.id = o.card_id)) THEN
    RAISE EXCEPTION 'card_outcomes has rows without a card' USING ERRCODE = '23503';
  END IF;
END
$$;
UPDATE crm.action_cards a
   SET outcome = o.outcome, outcome_actor = o.actor, outcome_channel = o.channel, outcome_seen_version = o.seen_version,
       outcome_initial_fields = o.initial_fields, outcome_seen_fields = o.seen_fields, outcome_final_fields = o.final_fields,
       outcome_edited_fields = o.edited_fields, outcome_edited_vs_initial = o.edited_fields_vs_initial,
       outcome_final_ref = o.final_ref, outcome_decided_at = o.decided_at
  FROM crm.card_outcomes o
 WHERE o.shop_id = a.shop_id AND o.card_id = a.id;
DO $$
BEGIN
  IF (SELECT count(*) FROM crm.action_cards WHERE outcome IS NOT NULL) <> (SELECT count(*) FROM crm.card_outcomes) THEN
    RAISE EXCEPTION 'card outcome copy count mismatch' USING ERRCODE = '23514';
  END IF;
END
$$;
ALTER TABLE crm.action_cards FORCE ROW LEVEL SECURITY;
DROP TABLE crm.card_outcomes;

-- 하루 숫자(A4)는 결과가 난 매장 달력일로 센다(D-124).
CREATE INDEX action_cards_outcome_by_day ON crm.action_cards (shop_id, outcome_decided_at) WHERE outcome IS NOT NULL;

-- 원장 수락·치움(bv_app), 만료·대체(bv_system 1분 작업)가 남긴다.
GRANT UPDATE (outcome, outcome_actor, outcome_channel, outcome_seen_version, outcome_initial_fields, outcome_seen_fields,
  outcome_final_fields, outcome_edited_fields, outcome_edited_vs_initial, outcome_final_ref, outcome_decided_at)
  ON crm.action_cards TO bv_app, bv_system;
GRANT SELECT (outcome, outcome_actor, outcome_channel, outcome_seen_version, outcome_initial_fields, outcome_seen_fields,
  outcome_final_fields, outcome_edited_fields, outcome_edited_vs_initial, outcome_final_ref, outcome_decided_at)
  ON crm.action_cards TO bv_system;
-- 감독(bv_ops)은 예전처럼 결과만 읽는다(뷰가 쓰는 칸만, 매장 범위 RLS 그대로).
GRANT SELECT (shop_id, id, kind, contact_id, outcome, outcome_actor, outcome_channel, outcome_seen_version, outcome_initial_fields,
  outcome_seen_fields, outcome_final_fields, outcome_edited_fields, outcome_edited_vs_initial, outcome_final_ref, outcome_decided_at)
  ON crm.action_cards TO bv_ops;

-- 읽기 전용 호환 뷰: 예전 card_outcomes와 같은 칸 이름. 부르는 역할의 RLS를 그대로 받는다(security_invoker).
CREATE VIEW crm.card_outcomes WITH (security_invoker = true) AS
SELECT shop_id, id AS card_id, outcome,
       CASE kind WHEN 'booking_registration' THEN 'booking' ELSE kind END AS card_kind,
       outcome_channel AS channel, contact_id, outcome_actor AS actor, outcome_seen_version AS seen_version,
       outcome_initial_fields AS initial_fields, outcome_seen_fields AS seen_fields, outcome_final_fields AS final_fields,
       outcome_edited_fields AS edited_fields, outcome_edited_vs_initial AS edited_fields_vs_initial,
       outcome_final_ref AS final_ref, outcome_decided_at AS decided_at
  FROM crm.action_cards
 WHERE outcome IS NOT NULL;
GRANT SELECT ON crm.card_outcomes TO bv_app, bv_system, bv_ops;

-- 결과만 남기는 UPDATE는 카드 판을 올리지 않는다(#296 🟡). 결과는 카드 내용이 아니라 기록이라, 수락이 돌려준 판이
-- outcome_final_ref·event_log 참조와 화면이 쥔 판에서 그대로 최종 판이다. 다른 칸이 바뀌면 018처럼 판을 올린다.
CREATE FUNCTION crm.action_cards_next_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  record_only constant text[] := ARRAY['version', 'updated_at', 'outcome', 'outcome_actor', 'outcome_channel', 'outcome_seen_version',
    'outcome_initial_fields', 'outcome_seen_fields', 'outcome_final_fields', 'outcome_edited_fields', 'outcome_edited_vs_initial',
    'outcome_final_ref', 'outcome_decided_at'];
BEGIN
  IF (to_jsonb(NEW) - record_only) = (to_jsonb(OLD) - record_only) THEN
    NEW.version := OLD.version;
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.version := OLD.version + 1;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.action_cards_next_version() FROM PUBLIC;
DROP TRIGGER action_cards_next_version ON crm.action_cards;
CREATE TRIGGER action_cards_next_version BEFORE UPDATE ON crm.action_cards
  FOR EACH ROW EXECUTE FUNCTION crm.action_cards_next_version();

-- 시스템이 대체·만료로 닫은 카드에 같은 결과를 남기는 길(#296 🟡). 058 system_card_transitions는 상태 전이만 열어 둬서
-- 상태를 안 바꾸는 결과 UPDATE를 막는다. 닫힌 이유와 결과가 같을 때만, 결과가 아직 없을 때만 연다.
-- 대기 카드를 대체·만료로 닫는 전이 자체는 그 작업(1분 작업)을 붙일 때 정책에 더한다.
DROP POLICY system_card_transitions ON crm.action_cards;
CREATE POLICY system_card_transitions ON crm.action_cards AS RESTRICTIVE FOR UPDATE TO bv_system
  USING ((kind = 'completion_cycle' AND status = 'dismissed' AND dismiss_reason = 'rescheduled')
    OR (status = 'dismissing' AND undo_until < clock_timestamp())
    OR (status = 'dismissed' AND dismiss_reason IN ('expired', 'superseded') AND outcome IS NULL))
  WITH CHECK ((status = 'dismissed' AND dismiss_reason = 'user' AND undo_until IS NOT NULL AND resolved_at IS NOT NULL)
    OR (kind = 'completion_cycle' AND initial_deduction IS NOT NULL AND status = 'pending' AND dismiss_reason IS NULL
      AND resolved_at IS NULL AND EXISTS (
        SELECT 1 FROM crm.appointment a
         WHERE a.shop_id = action_cards.shop_id AND a.id = action_cards.appointment_id
           AND a.status = 'scheduled' AND a.customer_id = action_cards.customer_id
           AND a.cycle_seq = action_cards.cycle_seq AND a.version = action_cards.appointment_version))
    OR (status = 'dismissed' AND dismiss_reason IN ('expired', 'superseded') AND outcome = dismiss_reason));
