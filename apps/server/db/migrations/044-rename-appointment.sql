-- DB 정리(ADR-0010): 예약 표 이름 정리 crm.appointment_m1 → crm.appointment. 040이 006 옛 crm.appointment를 지운 뒤에만 돈다.
-- 표 이름만 바꾸므로 칸·제약·인덱스·트리거·RLS 정책·칸 권한과 다른 표의 FK·정책 안 참조는 그대로 새 이름을 따라간다.
-- 함수 본문(plpgsql·sql)은 이름을 글자로 들고 있어 따라오지 않는다 — 옛 이름을 쓰는 함수는 아래에서 새 이름으로 다시 만든다.
-- 이력 표 appointment_m1_event는 공통 기록(event_log) 단계에서 옮기므로 여기서는 그대로 둔다.
ALTER TABLE crm.appointment_m1 RENAME TO appointment;

-- 옛 이름을 글자로 쓰던 함수 둘(018·021·023의 마지막 정의)을 새 이름으로 다시 만든다. 권한·SECURITY DEFINER는 그대로 남는다.
CREATE OR REPLACE FUNCTION crm.pre_visit_sms_render_inputs(message_id uuid)
 RETURNS TABLE(template_body text, customer_name text, shop_name text, shop_location text, menu_name text, pass_name text, wallet_balance text, remaining_sessions text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT template.body, customer.name, shop.name,
    concat_ws(' ', nullif(btrim(settings.location_text), ''), nullif(btrim(settings.naver_place_url), '')),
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
  JOIN crm.shop_settings settings ON settings.shop_id = message.shop_id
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

CREATE OR REPLACE FUNCTION crm.capture_completion_appointment()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.kind = 'completion_cycle' AND (TG_OP = 'INSERT' OR
      (OLD.status = 'dismissed' AND OLD.dismiss_reason IN ('rescheduled', 'user') AND NEW.status = 'pending')) THEN
    SELECT start_at, duration_min, menu_id INTO NEW.appointment_start_at, NEW.appointment_duration_min, NEW.appointment_menu_id
      FROM crm.appointment WHERE shop_id = NEW.shop_id AND id = NEW.appointment_id;
  END IF;
  RETURN NEW;
END
$function$

;

