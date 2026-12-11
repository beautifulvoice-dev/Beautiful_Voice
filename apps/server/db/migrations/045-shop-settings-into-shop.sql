-- DB 정리(ADR-0010): 매장 설정(crm.shop_settings, 매장당 한 줄)을 crm.shop의 칸으로 합친다.
-- 설정은 늘 매장과 함께 읽고 따로 가리키는 표가 없어서 본체에 붙인다. 칸 이름·값·검사·역할별 칸 권한은 그대로 옮긴다.
-- ADR-0010은 JSONB 칸을 적었지만, 칸 단위 권한(앱은 일부 칸만 고침, 발송 워커는 발송 멈춤만 고침)을 DB가 계속 지키도록
-- 일반 칸으로 옮긴다. 설정 API 응답 모양은 그대로다. 수정 시각은 매장의 updated_at 하나를 쓴다.
ALTER TABLE crm.shop
  ADD COLUMN business_hours jsonb CHECK (business_hours IS NULL OR jsonb_typeof(business_hours) = 'object'),
  ADD COLUMN refund_policy text,
  ADD COLUMN naver_place_url text,
  ADD COLUMN instagram_url text,
  ADD COLUMN landing_url text,
  ADD COLUMN location_text text,
  ADD COLUMN require_staff_selection boolean NOT NULL DEFAULT false,
  ADD COLUMN pre_visit_hours integer NOT NULL DEFAULT 24 CHECK (pre_visit_hours BETWEEN 1 AND 168),
  ADD COLUMN sms_paused_at timestamptz,
  ADD COLUMN owner_contact_phone text CONSTRAINT shop_owner_contact_phone_digits CHECK (owner_contact_phone IS NULL OR owner_contact_phone ~ '^0[0-9]{8,10}$');

-- 전 매장 행을 옮긴다(강제 RLS는 소유자에게도 걸려 잠깐 끈다). 설정 줄이 없는 매장은 기본값 그대로다.
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.shop_settings NO FORCE ROW LEVEL SECURITY;
UPDATE crm.shop s SET business_hours = x.business_hours, refund_policy = x.refund_policy, naver_place_url = x.naver_place_url,
  instagram_url = x.instagram_url, landing_url = x.landing_url, location_text = x.location_text,
  require_staff_selection = x.require_staff_selection, pre_visit_hours = x.pre_visit_hours, sms_paused_at = x.sms_paused_at,
  owner_contact_phone = x.owner_contact_phone, updated_at = greatest(s.updated_at, x.updated_at)
  FROM crm.shop_settings x WHERE x.shop_id = s.id;
DO $$
DECLARE
  missing bigint;
BEGIN
  -- 옮긴 값이 하나라도 다르면 멈춘다(건수·값 대조).
  SELECT count(*) INTO missing FROM crm.shop_settings x JOIN crm.shop s ON s.id = x.shop_id
   WHERE (s.business_hours, s.refund_policy, s.naver_place_url, s.instagram_url, s.landing_url, s.location_text,
          s.require_staff_selection, s.pre_visit_hours, s.sms_paused_at, s.owner_contact_phone)
     IS DISTINCT FROM (x.business_hours, x.refund_policy, x.naver_place_url, x.instagram_url, x.landing_url, x.location_text,
          x.require_staff_selection, x.pre_visit_hours, x.sms_paused_at, x.owner_contact_phone);
  IF missing > 0 THEN
    RAISE EXCEPTION 'shop settings copy mismatch: % shops', missing USING ERRCODE = '23514';
  END IF;
END
$$;
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;

-- 역할별 칸 권한은 007·015·018·034의 shop_settings 권한과 같다.
GRANT UPDATE (business_hours, refund_policy, naver_place_url, instagram_url, landing_url, location_text,
  require_staff_selection, pre_visit_hours, owner_contact_phone, updated_at) ON crm.shop TO bv_app;
GRANT SELECT (id, name, timezone, business_hours, refund_policy, naver_place_url, instagram_url, landing_url, location_text,
  require_staff_selection, pre_visit_hours, sms_paused_at, owner_contact_phone, created_at, updated_at) ON crm.shop TO bv_ai_executor;
GRANT SELECT (sms_paused_at, owner_contact_phone), UPDATE (sms_paused_at) ON crm.shop TO bv_system;
GRANT UPDATE (owner_contact_phone) ON crm.shop TO bv_provision;
-- 행 범위: shop_settings는 shop_scope(지금 매장) 하나였지만 crm.shop에는 bv_provision 전 행 정책(012 provision_shop)과
-- bv_system 전 행 읽기 정책(018 system_shop_index)이 있다. 허용 정책은 OR이라 개설 계정이 다른 매장의 원장 번호까지 고칠 수 있게 되므로,
-- 개설 계정의 UPDATE는 지금 매장(open-shop이 app.shop_id를 새 매장으로 둔다)만 되게 제한 정책으로 막는다.
CREATE POLICY provision_update_current_shop ON crm.shop AS RESTRICTIVE FOR UPDATE TO bv_provision
  USING (id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.shop_id', true), '')::uuid);
-- ASSUMPTION: 발송 워커(bv_system)는 매장 목록을 돌려고 전 매장 행을 읽으므로 원장 번호·발송 멈춤도 전 매장 것이 읽힌다.
-- RLS는 칸마다 행 범위를 다르게 두지 못한다. 워커 코드는 늘 shop_id 조건으로 읽고, 고칠 수 있는 칸은 발송 멈춤 하나라 받아들인다(PR #256).

-- 사전 안내 렌더 입력 함수(044의 마지막 정의)는 설정 표를 글자로 붙이고 있어 매장 칸을 읽게 다시 만든다.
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
    SELECT body FROM crm.sms_templates WHERE shop_id = message.shop_id AND template_key = 'pre_visit' FOR SHARE
  ) template ON true
  LEFT JOIN crm.customer_pass pass ON pass.shop_id = message.shop_id AND pass.customer_id = message.customer_id
    AND pass.is_primary AND pass.is_active
  WHERE message.shop_id = nullif(current_setting('app.shop_id', true), '')::uuid
    AND message.id = message_id AND message.kind = 'pre_visit_auto' AND message.status = 'scheduled'
    AND message.claimed_at IS NULL AND message.quota_reserved_at IS NULL
$function$

;

-- 옛 설정 줄을 만들던 트리거와 그 함수, 표를 지운다.
DROP TRIGGER shop_create_settings ON crm.shop;
DROP FUNCTION crm.create_shop_settings();
DROP TABLE crm.shop_settings;
