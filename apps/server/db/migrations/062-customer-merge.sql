-- 번호 합치기(정본 M6-R10, ST-M6-19): 같은 번호로 둘로 나뉜 고객을 하나로 합친다. 되돌리기 없음.
-- 옮기기는 이 함수 하나로만 한다 — 앱 역할(bv_app)에는 기록·지갑·횟수권·문자·카드의 고객 ID를 바꿀 권한을 주지 않는다
-- (예약은 예약 수정에서 손님을 바꿀 수 있어 원래 열려 있다).
--
-- 고객 ID를 끼고 이어진 복합 FK 셋(차감→횟수권, 문자→카드, 카드→카드)은 한 표씩 옮기면 중간에 깨진다.
-- 그래서 DEFERRABLE INITIALLY IMMEDIATE로 바꾸고 함수 안에서만 미뤘다가 끝에서 바로 검사한다. 다른 쓰기는 지금처럼 즉시 검사.
ALTER TABLE crm.wallet_entry ALTER CONSTRAINT wallet_entry_pass_fk DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE crm.action_cards ALTER CONSTRAINT action_cards_shop_id_customer_id_appointment_id_source_act_fkey DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE crm.sms_messages ALTER CONSTRAINT sms_messages_shop_id_customer_id_appointment_id_action_car_fkey DEFERRABLE INITIALLY IMMEDIATE;

-- from_id 고객의 예약·기록·지갑 거래(지운 거래 포함)·횟수권·문자·카드를 to_id 고객으로 옮긴다.
-- 두 고객을 id 순서로 잠그고, 요청한 version과 다르면 아무것도 하지 않는다(version_conflict).
-- 남는 고객이 숨김이면 되살리고, 대표 횟수권이 이미 있으면 옮겨 온 횟수권의 대표 표시를 끈다. 옮겨 간 고객은 숨긴다.
-- 고객 칸(이름·번호·동네·생일·수신 거부)은 남는 고객 것을 그대로 둔다. ASSUMPTION: 정본에 없음, 옮겨 간 쪽은 숨김으로 남아 볼 수 있다.
-- 문자 다시 맞추기·카드 해결·행동 로그는 같은 트랜잭션에서 서버 도메인 코드가 한다.
-- 결과: {result: merged, customerVersion, moved:{…}} | {result: version_conflict|not_found|invalid}
CREATE FUNCTION crm.merge_customers(target_shop uuid, from_id uuid, to_id uuid, from_version integer, to_version integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  found_count integer;
  stale boolean;
  n_appointments integer; n_notes integer; n_entries integer; n_passes integer; n_sms integer; n_cards integer;
  new_version integer;
BEGIN
  IF target_shop IS DISTINCT FROM nullif(current_setting('app.shop_id', true), '')::uuid THEN
    RAISE EXCEPTION 'merge_customers: shop mismatch' USING ERRCODE = '42501';
  END IF;
  IF from_id = to_id THEN RETURN jsonb_build_object('result', 'invalid'); END IF;

  SELECT count(*), bool_or((c.id = from_id AND c.version <> from_version) OR (c.id = to_id AND c.version <> to_version))
    INTO found_count, stale
    FROM (SELECT id, version FROM crm.customer
           WHERE shop_id = target_shop AND id IN (from_id, to_id) ORDER BY id FOR UPDATE) c;
  IF found_count <> 2 THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
  IF stale THEN RETURN jsonb_build_object('result', 'version_conflict'); END IF;

  SET CONSTRAINTS crm.wallet_entry_pass_fk,
                  crm.action_cards_shop_id_customer_id_appointment_id_source_act_fkey,
                  crm.sms_messages_shop_id_customer_id_appointment_id_action_car_fkey DEFERRED;

  UPDATE crm.customer_pass SET is_primary = false
   WHERE shop_id = target_shop AND customer_id = from_id AND is_primary
     AND EXISTS (SELECT 1 FROM crm.customer_pass p
                  WHERE p.shop_id = target_shop AND p.customer_id = to_id AND p.is_primary AND p.is_active);
  UPDATE crm.customer_pass SET customer_id = to_id WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_passes = ROW_COUNT;
  UPDATE crm.wallet_entry SET customer_id = to_id WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_entries = ROW_COUNT;
  UPDATE crm.appointment SET customer_id = to_id WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_appointments = ROW_COUNT;
  UPDATE crm.customer_notes SET customer_id = to_id WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_notes = ROW_COUNT;
  -- 합치기를 부른 고르기 카드(choice)는 남는 고객과 부딪혔다고 적혀 있다. 옮기면 자기 자신과 부딪힌 카드가 되므로
  -- 부딪힌 쪽을 옮겨 간 고객으로 바꿔 적는다("이 번호가 그 고객과 겹쳤다"는 기록은 그대로).
  UPDATE crm.action_cards SET customer_id = to_id,
         conflicting_customer_id = CASE WHEN conflicting_customer_id = to_id THEN from_id ELSE conflicting_customer_id END
   WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_cards = ROW_COUNT;
  UPDATE crm.sms_messages SET customer_id = to_id WHERE shop_id = target_shop AND customer_id = from_id;
  GET DIAGNOSTICS n_sms = ROW_COUNT;

  SET CONSTRAINTS crm.wallet_entry_pass_fk,
                  crm.action_cards_shop_id_customer_id_appointment_id_source_act_fkey,
                  crm.sms_messages_shop_id_customer_id_appointment_id_action_car_fkey IMMEDIATE;

  UPDATE crm.customer SET active = false, deactivated_at = coalesce(deactivated_at, clock_timestamp())
   WHERE shop_id = target_shop AND id = from_id;
  UPDATE crm.customer SET active = true, deactivated_at = NULL
   WHERE shop_id = target_shop AND id = to_id RETURNING version INTO new_version;

  RETURN jsonb_build_object('result', 'merged', 'customerVersion', new_version, 'moved', jsonb_build_object(
    'appointments', n_appointments, 'notes', n_notes, 'walletEntries', n_entries,
    'passes', n_passes, 'smsMessages', n_sms, 'cards', n_cards));
END
$$;
REVOKE ALL ON FUNCTION crm.merge_customers(uuid, uuid, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.merge_customers(uuid, uuid, uuid, integer, integer) TO bv_app;
