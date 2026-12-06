-- A1-2 초대 링크 로그인(M01 O-3): 원장이 초대 코드로 카카오 로그인하면 그 카카오 ID를 매장 원장 자리에 묶는다.
-- 앱(bv_app)은 초대 표에 권한이 없다. 이 함수 하나로만 쓴다 — 코드 해시가 맞는 초대 한 줄만 보고,
-- 그 매장 원장 자리만 고친다. 카카오 ID는 서버가 카카오에서 받은 값만 넘긴다(브라우저 값이 아니다).
-- 결과: linked(묶음, 또는 이미 같은 계정) / invalid(모름·사용됨·무효·다른 원장) / expired / kakao_in_use(다른 매장 원장).

-- 정의자(표 주인)도 FORCE RLS를 받으므로, 함수가 설정한 코드 해시와 같은 초대 한 줄만 보이게 한다.
-- 다른 역할은 표 권한이 없어 이 정책으로 아무것도 못 본다.
CREATE POLICY redeem_invite ON crm.owner_invite
  USING (token_hash = decode(nullif(current_setting('app.invite_token_hash', true), ''), 'hex'))
  WITH CHECK (token_hash = decode(nullif(current_setting('app.invite_token_hash', true), ''), 'hex'));

CREATE FUNCTION crm.redeem_owner_invite(invite_hash bytea, kakao_id text)
RETURNS TABLE (result text, owner_user_id uuid, owner_shop_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  previous_shop_id text := current_setting('app.shop_id', true);
  invite record;
  seat record;
BEGIN
  IF octet_length(invite_hash) IS DISTINCT FROM 32 OR kakao_id !~ '^[1-9][0-9]{0,18}$' THEN
    RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid; RETURN;
  END IF;
  PERFORM set_config('app.invite_token_hash', encode(invite_hash, 'hex'), true);
  SELECT i.id, i.shop_id, i.used_at, i.revoked_at, i.expires_at INTO invite
    FROM crm.owner_invite i WHERE i.token_hash = invite_hash FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.invite_token_hash', '', true);
    RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid; RETURN;
  END IF;

  PERFORM set_config('app.shop_id', invite.shop_id::text, true);
  SELECT m.user_id, m.kakao_user_id INTO seat FROM crm.user_membership m WHERE m.shop_id = invite.shop_id FOR UPDATE;

  IF seat.kakao_user_id = kakao_id THEN
    -- 같은 원장이 링크를 다시 눌렀다. 그냥 로그인.
    result := 'linked'; owner_user_id := seat.user_id; owner_shop_id := invite.shop_id;
  ELSIF seat.user_id IS NULL OR seat.kakao_user_id IS NOT NULL OR invite.used_at IS NOT NULL OR invite.revoked_at IS NOT NULL THEN
    result := 'invalid';
  ELSIF invite.expires_at <= clock_timestamp() THEN
    result := 'expired';
  ELSE
    BEGIN
      UPDATE crm.user_membership SET kakao_user_id = kakao_id, updated_at = clock_timestamp()
       WHERE shop_id = invite.shop_id;
      UPDATE crm.owner_invite SET used_at = clock_timestamp() WHERE id = invite.id;
      result := 'linked'; owner_user_id := seat.user_id; owner_shop_id := invite.shop_id;
    EXCEPTION WHEN unique_violation THEN
      -- 카카오 ID는 매장 하나에만 묶인다(005 UNIQUE). 이 계정은 이미 다른 매장 원장이다.
      result := 'kakao_in_use'; owner_user_id := NULL; owner_shop_id := NULL;
    END;
  END IF;

  PERFORM set_config('app.shop_id', coalesce(previous_shop_id, ''), true);
  PERFORM set_config('app.invite_token_hash', '', true);
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION crm.redeem_owner_invite(bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.redeem_owner_invite(bytea, text) TO bv_app;
