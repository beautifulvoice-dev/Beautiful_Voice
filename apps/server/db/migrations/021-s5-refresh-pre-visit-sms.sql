-- The worker can read the inputs only for an unclaimed reminder in its current shop.
CREATE FUNCTION crm.pre_visit_sms_render_inputs(message_id uuid)
RETURNS TABLE (
  template_body text, customer_name text, shop_name text, shop_location text,
  menu_name text, pass_name text, wallet_balance text, remaining_sessions text
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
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
  JOIN crm.appointment_m1 appointment ON appointment.shop_id = message.shop_id AND appointment.id = message.appointment_id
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
$$;
REVOKE ALL ON FUNCTION crm.pre_visit_sms_render_inputs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.pre_visit_sms_render_inputs(uuid) TO bv_system;

-- Keep the snapshot and first claim atomic without letting the worker edit approved content.
CREATE FUNCTION crm.claim_rendered_pre_visit_sms(
  message_id uuid, expected_version integer, claimed_on timestamptz,
  body text, body_bytes integer, sms_type text, title text
)
RETURNS TABLE(version integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE crm.sms_messages AS message
     SET rendered_body = body, byte_length = body_bytes, message_type = sms_type, lms_title = title,
         status = 'sending', claimed_at = claimed_on, quota_reserved_at = claimed_on
   WHERE message.shop_id = nullif(current_setting('app.shop_id', true), '')::uuid
     AND message.id = message_id AND message.version = expected_version
     AND message.kind = 'pre_visit_auto' AND message.status = 'scheduled'
     AND message.claimed_at IS NULL AND message.quota_reserved_at IS NULL
     AND claimed_on IS NOT NULL AND body IS NOT NULL
     AND ((sms_type = 'SMS' AND body_bytes BETWEEN 1 AND 90 AND title IS NULL)
       OR (sms_type = 'LMS' AND body_bytes BETWEEN 91 AND 2000 AND title IS NOT NULL))
   RETURNING message.version
$$;
REVOKE ALL ON FUNCTION crm.claim_rendered_pre_visit_sms(uuid, integer, timestamptz, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.claim_rendered_pre_visit_sms(uuid, integer, timestamptz, text, integer, text, text) TO bv_system;
