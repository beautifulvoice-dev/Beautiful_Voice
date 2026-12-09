-- B8-2 카드 결과(M12-R2·R3, ST-M12-1~11): 카드마다 결과 하나를 기한 없이 남긴다(M12-R15, 행동 기록 90일과 다름).
-- 수락이면 값 넷 — 처음 제안(1판), 수락 직전에 원장이 본 판, 최종 값, 고친 칸 — 을 함께 남긴다. 처음 제안은 덮어쓰지 않는다.
-- "그대로/고쳐서"는 @bv/scheduling/card-acceptance가 정하고, 그 결과만 여기에 둔다(A4 하루 숫자·B16 채점도 같은 함수).
-- 비교 칸 값은 ID·현지 날짜/시각·분만 받는다. 이름·번호·원문은 DB가 거절한다(ST-M12-18).
-- 034는 열린 PR(원장 연락 번호)이 쓰고 있어 035를 쓴다.
-- ASSUMPTION: card_id는 예약·문의 카드 표(주드 S05)가 머지되면 (shop_id, card_id) 복합 FK로 잇는다. 지금 카드 표
-- (action_cards)는 예약 ID가 필수라 제안 카드가 다른 표로 갈 수 있다(설계 E2).

CREATE FUNCTION crm.is_card_fields(fields jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  -- coalesce: 칸이 없거나 JSON null이면 비교가 NULL이 돼 CHECK를 그냥 통과하므로 FALSE로 본다(030과 같은 방식).
  SELECT fields IS NULL OR coalesce(
    jsonb_typeof(fields) = 'object'
    AND fields ?& ARRAY['customer', 'date', 'time', 'durationMin', 'menuId']
    AND fields - 'customer' - 'date' - 'time' - 'durationMin' - 'menuId' = '{}'::jsonb
    AND (jsonb_typeof(fields->'customer') = 'null'
      OR fields->'customer' = '{"kind": "candidate"}'::jsonb
      OR (fields->'customer'->>'kind' = 'customer'
          -- 괄호 필수: PostgreSQL에서 -가 ->보다 먼저 묶인다.
          AND (fields->'customer') - 'kind' - 'customerId' - 'createdFromCandidate' = '{}'::jsonb
          AND coalesce(fields->'customer'->>'customerId', '') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          AND coalesce(jsonb_typeof(fields->'customer'->'createdFromCandidate'), 'boolean') = 'boolean'))
    AND (jsonb_typeof(fields->'date') = 'null' OR coalesce(fields->>'date', '') ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$')
    AND (jsonb_typeof(fields->'time') = 'null' OR coalesce(fields->>'time', '') ~ '^([01]\d|2[0-3]):[0-5]\d$')
    AND (jsonb_typeof(fields->'durationMin') = 'null'
      OR (jsonb_typeof(fields->'durationMin') = 'number' AND (fields->>'durationMin')::numeric > 0
          AND (fields->>'durationMin')::numeric = trunc((fields->>'durationMin')::numeric)))
    AND (jsonb_typeof(fields->'menuId') = 'null' OR coalesce(fields->>'menuId', '') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
    false)
$$;

CREATE TABLE crm.card_outcomes (
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  card_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('accepted_as_is', 'accepted_edited', 'dismissed', 'expired', 'superseded')),
  -- 12/09는 예약·문의 카드. 고르기·후속 조치 카드는 만료가 없고(ST-M12-3) 결과 정의가 미정이라(미-M12-1) 아직 받지 않는다.
  card_kind text NOT NULL CHECK (card_kind IN ('booking', 'inquiry')),
  -- 카드의 채널은 카드를 만든 받은 연락의 채널이다(M12-R5). 원장 명령·시스템 카드는 contact_id가 없다(대표 숫자에서 빠짐, M12-R4).
  channel crm.source_channel,
  contact_id uuid,
  actor text NOT NULL CHECK (actor IN ('owner', 'system', 'agent', 'operator')),
  seen_version integer CHECK (seen_version >= 1),
  initial_fields jsonb CHECK (crm.is_card_fields(initial_fields)),
  seen_fields jsonb CHECK (crm.is_card_fields(seen_fields)),
  final_fields jsonb CHECK (crm.is_card_fields(final_fields)),
  edited_fields text[] CHECK (edited_fields <@ ARRAY['customer', 'date', 'time', 'duration', 'menu']),
  edited_fields_vs_initial text[] CHECK (edited_fields_vs_initial <@ ARRAY['customer', 'date', 'time', 'duration', 'menu']),
  final_ref jsonb CHECK (crm.is_action_log_ref(final_ref)),
  -- 하루 숫자는 결과가 난 날(매장 달력일)로 센다(D-124).
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (shop_id, card_id),
  -- 수락만 값 넷과 본 판을 가진다. 치움·만료·대체는 비운다.
  CONSTRAINT card_outcomes_accepted_values CHECK (
    CASE WHEN outcome IN ('accepted_as_is', 'accepted_edited')
      THEN num_nulls(seen_version, initial_fields, seen_fields, final_fields, edited_fields, edited_fields_vs_initial, final_ref) = 0
      ELSE num_nonnulls(seen_version, initial_fields, seen_fields, final_fields, edited_fields, edited_fields_vs_initial, final_ref) = 0
    END),
  CONSTRAINT card_outcomes_edited_matches CHECK (
    outcome NOT IN ('accepted_as_is', 'accepted_edited')
    OR (outcome = 'accepted_as_is') = (cardinality(edited_fields) = 0)),
  CONSTRAINT card_outcomes_channel_with_contact CHECK (contact_id IS NULL OR channel IS NOT NULL)
);

-- A4 하루 숫자: 매장별로 결과가 난 시각 범위를 읽는다.
CREATE INDEX card_outcomes_by_day ON crm.card_outcomes (shop_id, decided_at);

ALTER TABLE crm.card_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.card_outcomes FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.card_outcomes
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
-- 3초 안에 실행 취소한 치움만 결과에서 지운다(ST-M12-8). 다른 결과는 지우지 않는다 — 24시간 되돌리기도 결과는 그대로(ST-M12-11).
-- 3초는 앱이 지키고, DB는 1분 지난 치움을 지우지 못하게 막아 치움 숫자가 나중에 실수로 사라지지 않게 한다.
CREATE POLICY app_delete_undone_dismissal ON crm.card_outcomes AS RESTRICTIVE FOR DELETE TO bv_app
  USING (outcome = 'dismissed' AND decided_at > clock_timestamp() - interval '1 minute');

-- 원장 수락·치움은 앱(bv_app), 만료·대체는 1분 작업자(bv_system)가 남긴다. 결과는 고치지 않는다(UPDATE 권한 없음).
GRANT SELECT, INSERT ON crm.card_outcomes TO bv_app, bv_system;
GRANT DELETE ON crm.card_outcomes TO bv_app;
GRANT SELECT ON crm.card_outcomes TO bv_ops;

-- D-135: 카드 수락 행동 기록에 걸린 시간과 함께 원장이 어디서 수락했는지(웹·앱·폰 알림)를 남긴다.
ALTER TABLE crm.action_logs
  ADD COLUMN accept_surface text CHECK (accept_surface IN ('web', 'app', 'notification')),
  ADD CONSTRAINT action_logs_accept_surface_on_accept CHECK (accept_surface IS NULL OR event_type = 'card.accepted');
GRANT INSERT (accept_surface) ON crm.action_logs TO bv_app, bv_system;
GRANT SELECT (accept_surface) ON crm.action_logs TO bv_system, bv_ops;
