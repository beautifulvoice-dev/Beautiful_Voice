-- DB 정리(ADR-0010) 6단계: 초대(owner_invite)·원장 동의(owner_consent) 표를 없앤다.
-- 049~051은 열린 PR(#251·#253·#254)이 써서 052를 쓴다.
--
-- 초대: 매장마다 살아 있는 초대는 하나뿐이라(031 owner_invite_one_open) 원장 자리(shop_member) 칸 두 개로 둔다.
--       다시 발급하면 칸을 덮어써서 이전 초대는 저절로 무효가 된다. 쓴 뒤에도 해시는 남겨 같은 원장이 링크를 다시 누르면
--       그냥 로그인되게 한다(047과 같은 결과). 쓰인·무효 초대 이력은 event_log에 남긴다.
-- 동의: 동의 판마다 보여 준 글이 증거라 event_log에 영구 보관(expires_at NULL)으로 남긴다. detail에 판과 글을 둔다.
--       source(online·operator)는 actor(owner·operator)로 옮긴다.

-- 1) 공통 기록에 동의 내용 칸. 동의 줄에만 쓰고, 동의 줄은 영구 보관이다.
ALTER TABLE crm.event_log ADD COLUMN detail jsonb;
ALTER TABLE crm.event_log ADD CONSTRAINT event_log_detail_consent_only CHECK (
  CASE WHEN event_type = 'owner_consent' THEN
    jsonb_typeof(detail) = 'object' AND jsonb_typeof(detail->'version') = 'string' AND jsonb_typeof(detail->'text') = 'string'
    AND btrim(detail->>'version') <> '' AND btrim(detail->>'text') <> ''
    AND expires_at IS NULL AND actor IN ('owner', 'operator')
  ELSE detail IS NULL END
);
-- 같은 매장·같은 판의 동의는 한 번만(옛 PK user_id, version — 매장마다 원장은 한 명).
CREATE UNIQUE INDEX event_log_one_consent_per_version ON crm.event_log (shop_id, (detail->>'version'))
  WHERE event_type = 'owner_consent';

GRANT INSERT (detail, expires_at) ON crm.event_log TO bv_app;
-- 앱은 원장 본인 동의(owner)만, 운영 명령은 운영자 동의(operator)만 남긴다. 다른 줄은 지금처럼 90일 보관이다.
-- 일반 줄의 보관 기한도 앱이 늘려 잡지 못하게 기본값(90일) 안으로만 받는다(#262 리뷰).
CREATE POLICY app_consent_as_owner ON crm.event_log AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK ((event_type = 'owner_consent') = (expires_at IS NULL)
    AND (event_type <> 'owner_consent' OR actor = 'owner')
    AND (expires_at IS NULL OR expires_at <= clock_timestamp() + interval '90 days'));
GRANT INSERT (shop_id, trace_id, event_type, result_code, actor, detail, expires_at) ON crm.event_log TO bv_provision;
-- 개설 명령이 남기는 영구 줄은 운영자 동의와 다시 발급으로 무효가 된 초대 둘뿐이다.
CREATE POLICY provision_consent_only ON crm.event_log AS RESTRICTIVE FOR INSERT TO bv_provision
  WITH CHECK (actor = 'operator' AND expires_at IS NULL
    AND (event_type = 'owner_consent' OR (event_type = 'owner_invite' AND result_code = 'revoked')));

-- 2) 원장 자리에 살아 있는 초대 칸.
ALTER TABLE crm.shop_member
  ADD COLUMN invite_token_hash bytea UNIQUE CHECK (octet_length(invite_token_hash) = 32),
  ADD COLUMN invite_expires_at timestamptz,
  ADD CONSTRAINT shop_member_invite_pair CHECK ((invite_token_hash IS NULL) = (invite_expires_at IS NULL));

-- 001이 앱에 표 전체 SELECT를 줘서 새 칸(초대 해시)까지 읽힌다. 해시만 있으면 redeem 함수로 매장을 가져갈 수 있으니 칸 단위로 바꾼다.
REVOKE SELECT ON crm.shop_member FROM bv_app;
GRANT SELECT (id, shop_id, user_id, kakao_user_id, created_at, updated_at) ON crm.shop_member TO bv_app;
GRANT UPDATE (invite_token_hash, invite_expires_at) ON crm.shop_member TO bv_provision;
-- 다시 발급할 때 살아 있던 초대가 있었는지(무효 기록용)만 본다. 해시는 읽지 못한다.
GRANT SELECT (invite_expires_at) ON crm.shop_member TO bv_provision;

-- 정의자 함수(redeem_owner_invite)만 코드 해시로 원장 자리 한 줄을 찾는다. 정의자(표 주인)도 FORCE RLS를 받는다.
-- FOR UPDATE로 잠그므로 SELECT만이 아니라 모든 명령에 건다(032 redeem_invite와 같다). 다른 역할에는 걸리지 않는다.
CREATE POLICY redeem_invite_lookup ON crm.shop_member TO CURRENT_USER
  USING (invite_token_hash = decode(nullif(current_setting('app.invite_token_hash', true), ''), 'hex'))
  WITH CHECK (invite_token_hash = decode(nullif(current_setting('app.invite_token_hash', true), ''), 'hex'));

-- 3) 옮기기. 정의자도 FORCE RLS를 받으므로 잠시 끈다(같은 트랜잭션).
ALTER TABLE crm.owner_invite NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.owner_consent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.shop_member NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.event_log NO FORCE ROW LEVEL SECURITY;

-- 원장이 아직 안 묶였으면 살아 있는 초대, 묶였으면 쓴 초대의 해시를 옮긴다(매장마다 하나).
UPDATE crm.shop_member m SET invite_token_hash = i.token_hash, invite_expires_at = i.expires_at
  FROM crm.owner_invite i
 WHERE i.shop_id = m.shop_id AND i.revoked_at IS NULL
   AND ((m.kakao_user_id IS NULL AND i.used_at IS NULL) OR (m.kakao_user_id IS NOT NULL AND i.used_at IS NOT NULL));

-- 쓰인·무효 초대는 기록으로(영구). 해시는 옮기지 않는다.
INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, recorded_at, expires_at)
SELECT shop_id, gen_random_uuid(), 'owner_invite', CASE WHEN used_at IS NOT NULL THEN 'used' ELSE 'revoked' END,
       CASE WHEN used_at IS NOT NULL THEN 'owner' ELSE 'operator' END, NULL, coalesce(used_at, revoked_at), NULL
  FROM crm.owner_invite WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL;

INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, recorded_at, expires_at, detail)
SELECT m.shop_id, gen_random_uuid(), 'owner_consent', 'accepted',
       CASE c.source WHEN 'operator' THEN 'operator' ELSE 'owner' END, c.accepted_at, NULL,
       jsonb_build_object('version', c.version, 'text', c.consent_text)
  FROM crm.owner_consent c JOIN crm.shop_member m ON m.user_id = c.user_id;

DO $$
DECLARE
  open_before integer; open_after integer; consent_before integer; consent_after integer; closed_before integer; closed_after integer;
BEGIN
  SELECT count(*) INTO open_before FROM crm.owner_invite i JOIN crm.shop_member m ON m.shop_id = i.shop_id
   WHERE i.revoked_at IS NULL
     AND ((m.kakao_user_id IS NULL AND i.used_at IS NULL) OR (m.kakao_user_id IS NOT NULL AND i.used_at IS NOT NULL));
  SELECT count(*) INTO open_after FROM crm.shop_member WHERE invite_token_hash IS NOT NULL;
  SELECT count(*) INTO closed_before FROM crm.owner_invite WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL;
  SELECT count(*) INTO closed_after FROM crm.event_log WHERE event_type = 'owner_invite';
  SELECT count(*) INTO consent_before FROM crm.owner_consent;
  SELECT count(*) INTO consent_after FROM crm.event_log WHERE event_type = 'owner_consent';
  -- 원장 자리가 없는 사용자의 동의가 있으면 옮길 매장이 없다. 그때는 멈추고 사람이 본다.
  IF open_before <> open_after OR closed_before <> closed_after OR consent_before <> consent_after THEN
    RAISE EXCEPTION '052 옮기기 건수 불일치: 초대 % → %, 지난 초대 % → %, 동의 % → %',
      open_before, open_after, closed_before, closed_after, consent_before, consent_after;
  END IF;
END
$$;

ALTER TABLE crm.shop_member FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.event_log FORCE ROW LEVEL SECURITY;

-- 4) 초대 쓰기 함수: 원장 자리 칸을 본다. 결과 값과 판정 순서는 047과 같다.
CREATE OR REPLACE FUNCTION crm.redeem_owner_invite(invite_hash bytea, kakao_id text)
 RETURNS TABLE(result text, owner_user_id uuid, owner_shop_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  previous_shop_id text := current_setting('app.shop_id', true);
  seat record;
BEGIN
  IF octet_length(invite_hash) IS DISTINCT FROM 32 OR kakao_id !~ '^[1-9][0-9]{0,18}$' THEN
    RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid; RETURN;
  END IF;
  PERFORM set_config('app.invite_token_hash', encode(invite_hash, 'hex'), true);
  SELECT m.shop_id, m.user_id, m.kakao_user_id, m.invite_expires_at INTO seat
    FROM crm.shop_member m WHERE m.invite_token_hash = invite_hash FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.invite_token_hash', '', true);
    RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid; RETURN;
  END IF;

  PERFORM set_config('app.shop_id', seat.shop_id::text, true);
  IF seat.kakao_user_id = kakao_id THEN
    -- 같은 원장이 링크를 다시 눌렀다. 그냥 로그인.
    result := 'linked'; owner_user_id := seat.user_id; owner_shop_id := seat.shop_id;
  ELSIF seat.kakao_user_id IS NOT NULL THEN
    result := 'invalid';
  ELSIF seat.invite_expires_at <= clock_timestamp() THEN
    result := 'expired';
  ELSE
    BEGIN
      UPDATE crm.shop_member SET kakao_user_id = kakao_id, updated_at = clock_timestamp()
       WHERE shop_id = seat.shop_id;
      INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, expires_at)
      VALUES (seat.shop_id, gen_random_uuid(), 'owner_invite', 'used', 'owner', NULL);
      result := 'linked'; owner_user_id := seat.user_id; owner_shop_id := seat.shop_id;
    EXCEPTION WHEN unique_violation THEN
      -- 카카오 ID는 매장 하나에만 묶인다(005 UNIQUE). 이 계정은 이미 다른 매장 원장이다.
      result := 'kakao_in_use'; owner_user_id := NULL; owner_shop_id := NULL;
    END;
  END IF;

  PERFORM set_config('app.shop_id', coalesce(previous_shop_id, ''), true);
  PERFORM set_config('app.invite_token_hash', '', true);
  RETURN NEXT;
END
$function$;

DROP TABLE crm.owner_invite;
DROP TABLE crm.owner_consent;
