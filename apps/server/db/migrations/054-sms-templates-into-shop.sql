-- DB 정리(ADR-0010) 9단계: 문자 양식 표(sms_templates)를 매장(crm.shop)의 JSON 칸 하나로 옮긴다.
-- 051(#254, 확정 문자 양식) 위에 쌓는다. 052·053(#262·#263)과는 서로 의존하지 않는다.
--
-- 칸 모양: { "<양식 키>": { "id": uuid, "body": 본문, "version": 판, "updated_at": 시각 }, ... }
-- 문자 설정 화면 API(sms.openapi.yaml)는 그대로다 — 양식마다 id·version을 유지하고, PATCH는 id로 찾아 본문만 고친다.
-- 앱(bv_app)은 칸을 통째로 쓸 수 있지만 트리거가 본문 말고는 바꾸지 못하게 한다(옛 표: UPDATE(body)만). 판과 시각은 트리거가 올린다.
-- 표 주인이 아닌 모든 역할에 걸린다(운영 앱 계정은 bv_app의 멤버로 로그인하고 SET ROLE을 하지 않는다).
-- 새 매장은 칸 기본값으로 기본 양식을 받는다(옛 open-shop의 INSERT와 같다).

-- 1) 모양 검사와 기본값.
CREATE FUNCTION crm.is_sms_template_map(templates jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(templates) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(templates) t
     WHERE btrim(t.key) = ''
        OR jsonb_typeof(t.value) <> 'object'
        OR t.value - 'id' - 'body' - 'version' - 'updated_at' <> '{}'::jsonb
        OR coalesce(t.value->>'id', '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        OR jsonb_typeof(t.value->'body') IS DISTINCT FROM 'string' OR btrim(t.value->>'body') = ''
        OR jsonb_typeof(t.value->'version') IS DISTINCT FROM 'number'
        OR (t.value->>'version')::numeric < 1 OR (t.value->>'version')::numeric <> trunc((t.value->>'version')::numeric)
        OR jsonb_typeof(t.value->'updated_at') IS DISTINCT FROM 'string')
$$;

CREATE FUNCTION crm.default_sms_template_map() RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_object_agg(d.template_key, jsonb_build_object(
    'id', gen_random_uuid(), 'body', d.body, 'version', 1, 'updated_at', clock_timestamp())), '{}'::jsonb)
  FROM crm.default_sms_templates() d
$$;
REVOKE EXECUTE ON FUNCTION crm.default_sms_template_map() FROM PUBLIC;
-- 칸 기본값은 매장을 넣는 역할의 권한으로 돈다. 매장은 개설 명령(bv_provision)만 만든다.
GRANT EXECUTE ON FUNCTION crm.default_sms_template_map() TO bv_provision;

ALTER TABLE crm.shop ADD COLUMN sms_templates jsonb NOT NULL DEFAULT crm.default_sms_template_map()
  CONSTRAINT shop_sms_templates_shape CHECK (crm.is_sms_template_map(sms_templates));

-- 2) 옮기기. 기본값이 먼저 채워지므로 옛 줄로 덮는다(양식이 하나도 없던 매장은 빈 칸 — 옛 상태 그대로).
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.sms_templates NO FORCE ROW LEVEL SECURITY;
UPDATE crm.shop s SET sms_templates = coalesce((
  SELECT jsonb_object_agg(t.template_key, jsonb_build_object(
    'id', t.id, 'body', t.body, 'version', t.version, 'updated_at', t.updated_at))
    FROM crm.sms_templates t WHERE t.shop_id = s.id), '{}'::jsonb);
DO $$
DECLARE
  before_rows integer; after_rows integer; mismatched integer;
BEGIN
  SELECT count(*) INTO before_rows FROM crm.sms_templates;
  SELECT coalesce(sum((SELECT count(*) FROM jsonb_object_keys(sms_templates))), 0) INTO after_rows FROM crm.shop;
  SELECT count(*) INTO mismatched FROM crm.sms_templates t JOIN crm.shop s ON s.id = t.shop_id
   WHERE s.sms_templates->t.template_key->>'id' IS DISTINCT FROM t.id::text
      OR s.sms_templates->t.template_key->>'body' IS DISTINCT FROM t.body
      OR (s.sms_templates->t.template_key->>'version')::integer IS DISTINCT FROM t.version;
  IF before_rows <> after_rows OR mismatched <> 0 THEN
    RAISE EXCEPTION '054 옮기기 불일치: 양식 % → %, 값이 다른 양식 %', before_rows, after_rows, mismatched;
  END IF;
END
$$;
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;

-- 3) 앱은 본문만 고친다. 양식 추가·삭제·id 변경은 막고, 본문이 바뀐 양식만 판 +1·시각 갱신.
CREATE FUNCTION crm.guard_shop_sms_templates() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  merged jsonb := '{}'::jsonb;
  entry record;
  next_body jsonb;
BEGIN
  IF NEW.sms_templates IS NOT DISTINCT FROM OLD.sms_templates THEN RETURN NEW; END IF;
  -- 표 주인(마이그레이션 역할)만 통째로 바꿀 수 있다. 앱 로그인 역할은 bv_app의 멤버라 current_user 이름으로는 못 가린다.
  IF pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = 'crm.shop'::regclass), 'MEMBER') THEN RETURN NEW; END IF;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.sms_templates) k)
     IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(OLD.sms_templates) k) THEN
    RAISE EXCEPTION 'sms templates cannot be added or removed' USING ERRCODE = '42501';
  END IF;
  FOR entry IN SELECT key, value FROM jsonb_each(OLD.sms_templates) LOOP
    next_body := NEW.sms_templates->entry.key->'body';
    IF NEW.sms_templates->entry.key->'id' IS DISTINCT FROM entry.value->'id' THEN
      RAISE EXCEPTION 'sms template id cannot change' USING ERRCODE = '42501';
    END IF;
    merged := merged || jsonb_build_object(entry.key, CASE
      WHEN next_body IS DISTINCT FROM entry.value->'body' THEN entry.value || jsonb_build_object(
        'body', next_body, 'version', (entry.value->>'version')::integer + 1, 'updated_at', clock_timestamp())
      ELSE entry.value END);
  END LOOP;
  NEW.sms_templates := merged;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.guard_shop_sms_templates() FROM PUBLIC;
CREATE TRIGGER shop_sms_templates_guard BEFORE UPDATE OF sms_templates ON crm.shop
  FOR EACH ROW EXECUTE FUNCTION crm.guard_shop_sms_templates();

GRANT SELECT (sms_templates) ON crm.shop TO bv_app;
GRANT UPDATE (sms_templates) ON crm.shop TO bv_app;

-- 4) 사전 안내 렌더 입력 함수(045의 정의): 양식을 매장 칸에서 읽는다. 읽는 동안 매장 줄을 잡는다(옛 표의 FOR SHARE).
CREATE OR REPLACE FUNCTION crm.pre_visit_sms_render_inputs(message_id uuid)
 RETURNS TABLE(template_body text, customer_name text, shop_name text, shop_location text, menu_name text, pass_name text, wallet_balance text, remaining_sessions text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT template.body, customer.name, shop.name,
    concat_ws(' ', nullif(btrim(shop.location_text), ''), nullif(btrim(shop.naver_place_url), '')),
    appointment.menu_name_snapshot, pass.name,
    (SELECT coalesce(sum(entry.signed_delta), 0)::text FROM crm.wallet_entry entry
      WHERE entry.shop_id = message.shop_id AND entry.customer_id = message.customer_id
        AND entry.unit_type = 'amount' AND entry.deleted_at IS NULL),
    CASE WHEN pass.id IS NOT NULL THEN
      (SELECT coalesce(sum(entry.signed_delta), 0)::text FROM crm.wallet_entry entry
        WHERE entry.shop_id = message.shop_id AND entry.customer_id = message.customer_id
          AND entry.pass_id = pass.id AND entry.unit_type = 'sessions' AND entry.deleted_at IS NULL)
    END
  FROM crm.sms_messages message
  JOIN crm.appointment appointment ON appointment.shop_id = message.shop_id AND appointment.id = message.appointment_id
    AND appointment.customer_id = message.customer_id
  JOIN crm.customer customer ON customer.shop_id = message.shop_id AND customer.id = message.customer_id
  JOIN crm.shop shop ON shop.id = message.shop_id
  JOIN LATERAL (
    SELECT held.sms_templates->'pre_visit'->>'body' AS body FROM crm.shop held
     WHERE held.id = message.shop_id AND held.sms_templates ? 'pre_visit' FOR SHARE
  ) template ON true
  LEFT JOIN crm.customer_pass pass ON pass.shop_id = message.shop_id AND pass.customer_id = message.customer_id
    AND pass.is_primary AND pass.is_active
  WHERE message.shop_id = nullif(current_setting('app.shop_id', true), '')::uuid
    AND message.id = message_id AND message.kind = 'pre_visit_auto' AND message.status = 'scheduled'
    AND message.claimed_at IS NULL AND message.quota_reserved_at IS NULL
$function$;

DROP TABLE crm.sms_templates;
