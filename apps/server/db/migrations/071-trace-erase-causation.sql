-- A10 기록 잇기(L-R2, AC-LOG-1). 말소 기록(contact.erased)도 같은 연락의 바로 앞 사건을 causation_id로 가리킨다.
-- 지금까지는 causation_id 없이 남아 받음 → 판정 → 카드 → 말소가 한 줄로 안 읽혔다. 함수 본문은 061과 같고 기록 한 줄만 바뀐다.
-- 번호는 열린 PR 두 개(#310·#316)가 069를 쓰고 있어 071로 둔다.
CREATE OR REPLACE FUNCTION crm.erase_inbound_contact(p_shop uuid, p_contact uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  erased_trace uuid;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[a-z][a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'erase reason code required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.shop_id', p_shop::text, true);
  -- 연락을 먼저 잠근다 — 같은 때 카드에 붙이는 쪽(contact_ids 트리거의 FOR SHARE)이 끝난 뒤에 카드 확인을 본다.
  PERFORM 1 FROM crm.inbound_contact WHERE shop_id = p_shop AND id = p_contact FOR UPDATE;
  IF EXISTS (SELECT 1 FROM crm.action_cards a WHERE a.shop_id = p_shop AND a.contact_ids @> ARRAY[p_contact])
     OR EXISTS (SELECT 1 FROM crm.appointment ap WHERE ap.shop_id = p_shop AND ap.auto_applied_contact_id = p_contact) THEN
    PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
    RETURN false;
  END IF;
  UPDATE crm.inbound_contact
     SET raw_text = NULL, transcript = NULL, file_key = NULL, structured = NULL,
         counterpart_phone = NULL, sender_label = NULL, erased_at = clock_timestamp(), purge_due_at = NULL,
         lease_until = NULL, next_attempt_at = NULL,
         status = CASE WHEN status IN ('received', 'transcribed') THEN 'failed' ELSE status END,
         filter_reason = CASE WHEN status IN ('received', 'transcribed', 'failed')
                              THEN coalesce(filter_reason, 'judge_failed_expired') ELSE filter_reason END
   WHERE shop_id = p_shop AND id = p_contact AND erased_at IS NULL
  RETURNING trace_id INTO erased_trace;
  IF erased_trace IS NOT NULL THEN
    -- 같은 연락의 마지막 업무 사건 뒤에 잇는다(recordFlowEvent와 같은 규칙, 운영 조회 감사는 건너뛴다).
    INSERT INTO crm.event_log (shop_id, trace_id, causation_id, event_type, result_code, actor, target_kind, target_id, reason_code, expires_at)
    VALUES (p_shop, erased_trace,
      (SELECT e.id FROM crm.event_log e WHERE e.shop_id = p_shop AND e.trace_id = erased_trace AND e.event_type <> 'ops.log_query'
        ORDER BY e.recorded_at DESC, e.id DESC LIMIT 1),
      'contact.erased', 'ok', 'system', 'contact', p_contact, p_reason, NULL);
  END IF;
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  RETURN erased_trace IS NOT NULL;
END
$$;
