-- DB 정리(ADR-0010): 원장 자리 표 crm.user_membership → crm.shop_member. 이번 단계는 이름만 바꾼다.
-- 칸·제약·RLS 정책·칸 권한과 038 동의 정책 안 참조는 이름을 따라간다. 글자로 쓰던 초대 받기 함수만 다시 만든다.
-- 초대(owner_invite)·동의(owner_consent)를 이 표의 칸으로 합치는 것은 다음 단계다.
ALTER TABLE crm.user_membership RENAME TO shop_member;

CREATE OR REPLACE FUNCTION crm.redeem_owner_invite(invite_hash bytea, kakao_id text)
 RETURNS TABLE(result text, owner_user_id uuid, owner_shop_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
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
  SELECT m.user_id, m.kakao_user_id INTO seat FROM crm.shop_member m WHERE m.shop_id = invite.shop_id FOR UPDATE;

  IF seat.kakao_user_id = kakao_id THEN
    -- 같은 원장이 링크를 다시 눌렀다. 그냥 로그인.
    result := 'linked'; owner_user_id := seat.user_id; owner_shop_id := invite.shop_id;
  ELSIF seat.user_id IS NULL OR seat.kakao_user_id IS NOT NULL OR invite.used_at IS NOT NULL OR invite.revoked_at IS NOT NULL THEN
    result := 'invalid';
  ELSIF invite.expires_at <= clock_timestamp() THEN
    result := 'expired';
  ELSE
    BEGIN
      UPDATE crm.shop_member SET kakao_user_id = kakao_id, updated_at = clock_timestamp()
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
$function$

;
