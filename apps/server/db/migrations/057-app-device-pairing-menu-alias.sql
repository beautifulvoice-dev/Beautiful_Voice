-- v2.6.2 A0-2: 앱 기기·앱 연결 코드·메뉴 별칭. 표는 app_device 하나만 늘린다(ADR-0010, 명세 초안의 5표를 1표 + 칸으로).
--   - app_device: 기기마다 한 줄. 마지막 생존 신호(heartbeat)와 최근 14일 수집 진단 건수(capture_daily)를 칸으로 든다.
--     생존 신호 이력(가동률)은 event_log 'app.heartbeat' 기한 있는 줄로 남긴다(기존 권한 그대로).
--   - 앱 연결 코드: 원장 자리(shop_member) 칸 두 개(052 초대 코드와 같은 방식). 매장마다 살아 있는 코드는 하나다.
--   - 메뉴 별칭: menu.aliases 칸. 한 매장 안에서 별칭 하나는 메뉴 하나에만 붙는다(트리거).

-- 1) 앱 기기.
-- 진단 칸(heartbeat·capture_daily)은 운영자(bv_ops)가 모든 매장 것을 읽는다. 손님 글·이름이 실려 오지 않게 모양을 DB가 본다:
-- 키는 영문 코드, 값은 숫자·참거짓·null·짧은 영문 코드 글(9자리 넘는 숫자 줄은 번호로 보고 거절)·같은 모양의 객체(3단까지). 배열은 받지 않는다.
CREATE FUNCTION crm.is_app_diagnostics(j jsonb, depth integer DEFAULT 1) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
  k text;
  v jsonb;
BEGIN
  IF jsonb_typeof(j) IS DISTINCT FROM 'object' OR depth > 3 THEN
    RETURN false;
  END IF;
  FOR k, v IN SELECT key, value FROM jsonb_each(j) LOOP
    IF k !~ '^[A-Za-z0-9_.:-]{1,80}$' THEN
      RETURN false;
    END IF;
    CASE jsonb_typeof(v)
      WHEN 'object' THEN
        IF NOT crm.is_app_diagnostics(v, depth + 1) THEN RETURN false; END IF;
      WHEN 'string' THEN
        IF (v #>> '{}') !~ '^[A-Za-z0-9_.:+-]{0,64}$' OR (v #>> '{}') ~ '[0-9]{9,}' THEN RETURN false; END IF;
      WHEN 'array' THEN
        RETURN false;
      ELSE
        NULL;
    END CASE;
  END LOOP;
  RETURN true;
END
$$;

CREATE TABLE crm.app_device (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  -- 이 기기가 지금 쓰는 앱 세션(owner_session surface 'app'). 다시 연결하면 바뀐다.
  session_id uuid NOT NULL,
  -- 앱이 설치 때 만든 난수. 기기 고유번호가 아니다. 다시 깔면 새 기기다.
  install_id text NOT NULL CHECK (install_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  edition text NOT NULL CHECK (edition IN ('full', 'play', 'mini')),
  app_version text NOT NULL CHECK (app_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  version_code integer NOT NULL CHECK (version_code > 0),
  os_release text CHECK (char_length(os_release) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- 마지막 생존 신호. 앱은 15분마다 보낸다. 비어 있으면 아직 한 번도 안 받았다.
  heartbeat_at timestamptz,
  -- 마지막 생존 신호의 값(권한·켜짐 여부·대기 건수·마지막 수집 시각 등). 숫자·참거짓·시각·코드만 — 손님 글·이름·번호는 넣지 않는다.
  heartbeat jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (octet_length(heartbeat::text) <= 8192 AND crm.is_app_diagnostics(heartbeat)),
  -- 채팅+ 저장소 상태와 차선책(채팅+ 끄기 안내) 상태. 수집 상태 화면과 원격 스위치가 칸으로 읽는다.
  rcs_store_state text NOT NULL DEFAULT 'unknown' CHECK (rcs_store_state IN ('unknown', 'readable', 'locked', 'absent')),
  rcs_fallback_state text NOT NULL DEFAULT 'none'
    CHECK (rcs_fallback_state IN ('none', 'guide_shown', 'sms_pending', 'sms_confirmed', 'unverified')),
  -- 수집 진단: {"YYYY-MM-DD": {"분류:사유": {"seen":n,"dropped":n,"sent":n}}}. 매장 시간대 날짜, 서버가 14일만 남긴다.
  capture_daily jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (octet_length(capture_daily::text) <= 65536 AND crm.is_app_diagnostics(capture_daily)),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, install_id),
  UNIQUE (shop_id, id),
  FOREIGN KEY (shop_id, session_id) REFERENCES crm.owner_session (shop_id, id)
);
CREATE INDEX app_device_heartbeat ON crm.app_device (shop_id, heartbeat_at DESC);

ALTER TABLE crm.app_device ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.app_device FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.app_device
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
-- 앱 서버: 연결 때 넣고, 생존 신호·진단·버전을 고친다. 지우지 않는다(기기 기록은 남긴다).
GRANT SELECT ON crm.app_device TO bv_app;
GRANT INSERT (shop_id, session_id, install_id, edition, app_version, version_code, os_release) ON crm.app_device TO bv_app;
GRANT UPDATE (session_id, edition, app_version, version_code, os_release, heartbeat_at, heartbeat,
  rcs_store_state, rcs_fallback_state, capture_daily, version, updated_at) ON crm.app_device TO bv_app;
-- 운영자: 모든 매장의 수집 상태를 본다(내용은 숫자·코드뿐).
CREATE POLICY supervisor_read ON crm.app_device FOR SELECT TO bv_ops USING (true);
GRANT SELECT ON crm.app_device TO bv_ops;

-- 2) 앱 연결 코드. 웹(원장 세션)에서 만들고, 앱이 로그인 전에 코드로 앱 세션을 받는다.
--    코드 원문은 저장하지 않는다. 만든 뒤 10분. 쓰면 비운다. 틀린 코드는 어느 매장에도 닿지 않으므로
--    여러 번 틀리기 막기는 교환 API(요청 횟수 제한)가 한다.
ALTER TABLE crm.shop_member
  ADD COLUMN pairing_code_hash bytea UNIQUE CHECK (octet_length(pairing_code_hash) = 32),
  ADD COLUMN pairing_expires_at timestamptz,
  ADD CONSTRAINT shop_member_pairing_pair CHECK ((pairing_code_hash IS NULL) = (pairing_expires_at IS NULL));
-- 앱 서버(원장 세션)는 코드를 쓰기만 한다. 해시는 읽지 못한다 — 살아 있는 코드가 있는지만 본다.
GRANT UPDATE (pairing_code_hash, pairing_expires_at) ON crm.shop_member TO bv_app;
GRANT SELECT (pairing_expires_at) ON crm.shop_member TO bv_app;
-- 코드는 만든 뒤 10분만 산다. 앱 서버가 더 긴 기한을 적지 못하게 DB가 막는다(전역 유일 8자리 코드가 오래 노출되지 않게).
CREATE POLICY app_pairing_expiry_cap ON crm.shop_member AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (true)
  WITH CHECK (pairing_expires_at IS NULL OR pairing_expires_at <= clock_timestamp() + interval '10 minutes');

-- 정의자 함수만 코드 해시로 원장 자리 한 줄을 찾는다(052 redeem_invite_lookup과 같은 방식).
CREATE POLICY redeem_pairing_lookup ON crm.shop_member TO CURRENT_USER
  USING (pairing_code_hash = decode(nullif(current_setting('app.pairing_code_hash', true), ''), 'hex'))
  WITH CHECK (pairing_code_hash IS NULL);

-- 코드를 한 번만 쓴다. 맞으면 코드를 비우고 매장·원장을 돌려준다. 없거나 지났으면 아무 줄도 없다.
CREATE FUNCTION crm.redeem_app_pairing_code(code_hash bytea)
  RETURNS TABLE (owner_shop_id uuid, owner_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
BEGIN
  IF octet_length(code_hash) IS DISTINCT FROM 32 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.pairing_code_hash', encode(code_hash, 'hex'), true);
  RETURN QUERY
    UPDATE crm.shop_member m SET pairing_code_hash = NULL, pairing_expires_at = NULL, updated_at = clock_timestamp()
     WHERE m.pairing_code_hash = code_hash AND m.pairing_expires_at > clock_timestamp()
    RETURNING m.shop_id, m.user_id;
  PERFORM set_config('app.pairing_code_hash', '', true);
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
END
$$;
REVOKE ALL ON FUNCTION crm.redeem_app_pairing_code(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.redeem_app_pairing_code(bytea) TO bv_provision;

-- 3) 메뉴 별칭. 원장이 "메뉴 확인" 카드에서 직접 고른 시술명만 별칭이 된다(D-155 ③, D-163).
--    띄어쓰기·기호를 빼고 소문자로 다듬은 글. 연락에 적힌 시술명도 같은 방식으로 다듬어 견준다.
ALTER TABLE crm.menu ADD COLUMN aliases text[] NOT NULL DEFAULT '{}';
CREATE FUNCTION crm.is_menu_alias_list(aliases text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT cardinality(aliases) <= 50 AND array_position(aliases, NULL) IS NULL AND coalesce(bool_and(a ~ '^[^[:space:]]{1,40}$'), true)
    FROM unnest(aliases) a
$$;
ALTER TABLE crm.menu ADD CONSTRAINT menu_aliases_shape CHECK (crm.is_menu_alias_list(aliases));
CREATE INDEX menu_aliases ON crm.menu USING gin (aliases);

-- 한 매장 안에서 별칭 하나는 메뉴 하나에만. 같은 매장의 별칭 쓰기를 차례로 세워 동시 저장 경쟁을 막는다.
CREATE FUNCTION crm.menu_aliases_unique() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.aliases = '{}' OR (TG_OP = 'UPDATE' AND NEW.aliases = OLD.aliases) THEN
    RETURN NEW;
  END IF;
  IF (SELECT count(DISTINCT a) FROM unnest(NEW.aliases) a) <> cardinality(NEW.aliases) THEN
    RAISE EXCEPTION 'menu alias repeated' USING ERRCODE = '23505', CONSTRAINT = 'menu_aliases_unique';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('crm.menu_aliases:' || NEW.shop_id::text, 0));
  IF EXISTS (SELECT 1 FROM crm.menu m WHERE m.shop_id = NEW.shop_id AND m.id <> NEW.id AND m.aliases && NEW.aliases) THEN
    RAISE EXCEPTION 'menu alias already used by another menu' USING ERRCODE = '23505', CONSTRAINT = 'menu_aliases_unique';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.menu_aliases_unique() FROM PUBLIC;
CREATE TRIGGER menu_aliases_unique BEFORE INSERT OR UPDATE OF aliases ON crm.menu
  FOR EACH ROW EXECUTE FUNCTION crm.menu_aliases_unique();
GRANT INSERT (aliases), UPDATE (aliases) ON crm.menu TO bv_app;
