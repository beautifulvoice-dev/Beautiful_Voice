-- 24시간 되돌리기(status voided)의 문자 정리(설계 24 §4 D6 S1·S2, M6-R25·M7-R15·H0-18).
-- 되돌린 예약에 딸린 아직 안 나간 문자(확정·변경 확정·사전 안내)를 같은 트랜잭션에서 cancelled/appointment_reverted로 바꾸고,
-- 이미 나갔거나 나가는 중인 문자(sending·sent·unknown)는 건드리지 않고 id만 돌려준다(서버가 경고로 알린다).
--
-- bv_app 수정 제한 정책(reschedule_pre_visit_only)을 넓히지 않고 정의자 함수 하나로 연다 — 열린 PR(064 변경 확정 문자)도
-- 같은 정책을 다시 만들기 때문에, 정책을 건드리면 머지 순서에 따라 한쪽 줄이 사라진다. 이 함수는 예약이 이미 voided일 때만 돈다.
-- 매장 확인은 merge_customers(062)와 같다: 요청 매장이 app.shop_id와 다르면 거부. 정의자도 shop_scope RLS를 받는다.
-- 사후 문자(post_visit_approved)는 대상이 아니다 — voided는 scheduled에서만 오므로 승인된 사후 문자가 없다(028 보호 트리거 그대로).
-- 결과: (message_id, outcome) — outcome은 cancelled(이번에 취소) 또는 already_sent(나갔거나 나가는 중). 만든 순서.
CREATE FUNCTION crm.settle_booking_sms_on_revert(target_shop uuid, target_appointment uuid)
RETURNS TABLE (message_id uuid, outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF target_shop IS DISTINCT FROM nullif(current_setting('app.shop_id', true), '')::uuid THEN
    RAISE EXCEPTION 'settle_booking_sms_on_revert: shop mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM crm.appointment a
                  WHERE a.shop_id = target_shop AND a.id = target_appointment AND a.status = 'voided') THEN
    RAISE EXCEPTION 'settle_booking_sms_on_revert: appointment is not voided' USING ERRCODE = '55000';
  END IF;

  -- 공급자가 받지 않은 상태는 선점 이력(claimed_at·quota_reserved_at)과 상관없이 손님에게 간 적이 없다(설계 24 D6 S1).
  -- 한도에 막힌 것(blocked_rate_limited)도 취소해 두면 뒤에 [다시 보내기]가 생겨도 나가지 않는다(D6 S6).
  RETURN QUERY
  WITH cancelled AS (
    UPDATE crm.sms_messages m SET status = 'cancelled', cancel_reason = 'appointment_reverted'
     WHERE m.shop_id = target_shop AND m.appointment_id = target_appointment
       AND m.kind IN ('booking_confirmed', 'booking_changed', 'pre_visit_auto')
       AND m.status IN ('scheduled', 'queued', 'blocked_missing_vars', 'blocked_rate_limited')
    RETURNING m.id, m.created_at
  ), went AS (
    SELECT m.id, m.created_at FROM crm.sms_messages m
     WHERE m.shop_id = target_shop AND m.appointment_id = target_appointment
       AND m.kind IN ('booking_confirmed', 'booking_changed', 'pre_visit_auto')
       AND m.status IN ('sending', 'sent', 'unknown')
  )
  SELECT r.id, r.result_kind FROM (
    SELECT c.id, 'cancelled'::text AS result_kind, c.created_at FROM cancelled c
    UNION ALL
    SELECT w.id, 'already_sent'::text, w.created_at FROM went w
  ) r ORDER BY r.created_at, r.id;
END
$$;
REVOKE ALL ON FUNCTION crm.settle_booking_sms_on_revert(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.settle_booking_sms_on_revert(uuid, uuid) TO bv_app;
