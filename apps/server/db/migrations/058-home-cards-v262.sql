-- v2.6.2 A0-3: 홈 카드 새 종류·카드가 근거로 삼은 연락 전부·원장이 치운 이유. 056(받은 연락 말소) 위에 쌓는다.
-- 새 종류: 예약 변경·취소(늘 원장 승인, 폰 알림 바로 수락 없음 D-161), 손님 묻기(네이버 자동 등록 예약 #103),
--          후속 조치(네이버 반영 실패 등, 만료 없음), 원장 명령 승인(돈·문자·숨김, 만료 없음).
-- 명세 초안의 card_contact_ref 표 대신 카드의 contact_ids 칸에 둔다(ADR-0010). 말소 보호도 이 칸을 본다.

-- 1) 종류.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_check CHECK (kind IN (
  'completion_cycle', 'sms_follow_up', 'choice', 'booking_registration', 'inquiry',
  'booking_change', 'booking_cancel', 'customer_link', 'follow_up', 'command_confirm'));

-- 2) 새 칸.
ALTER TABLE crm.action_cards
  -- 카드가 근거로 삼은 받은 연락 전부(처음 연락·이어진 답·다른 채널 확인·물려받은 문의). contact_id(처음 연락)도 여기 든다.
  -- 카드가 닫혀도 남는다 — 카드 상세의 원문·이력과 말소 보호가 이 칸을 본다.
  ADD COLUMN contact_ids uuid[] NOT NULL DEFAULT '{}',
  -- 원장이 치울 때 한 번 누르는 이유(#111-5). 시스템이 닫은 카드는 비어 있다.
  ADD COLUMN owner_dismiss_reason text CHECK (owner_dismiss_reason IN ('already_handled', 'wrong_content', 'not_booking')),
  -- 변경·취소 카드의 대상 예약과, 카드를 만들 때 본 그 예약의 판. 수락할 때 판이 다르면 한 번 막는다(D-158).
  ADD COLUMN target_appointment_id uuid,
  ADD COLUMN target_seen_version integer CHECK (target_seen_version >= 1),
  ADD CONSTRAINT action_cards_target_appointment_fkey FOREIGN KEY (shop_id, target_appointment_id)
    REFERENCES crm.appointment (shop_id, id),
  ADD CONSTRAINT action_cards_target_pair CHECK ((target_appointment_id IS NULL) = (target_seen_version IS NULL)),
  ADD CONSTRAINT action_cards_contact_ids_shape CHECK (cardinality(contact_ids) <= 200 AND array_position(contact_ids, NULL) IS NULL),
  -- 원장 치우기는 치우는 중(3초 되돌리기) → 치움(user)으로 가므로, 이유는 치우는 중에 함께 적는다.
  ADD CONSTRAINT action_cards_owner_dismiss_only_user
    CHECK (owner_dismiss_reason IS NULL OR status = 'dismissing' OR dismiss_reason = 'user');

-- 기존 예약·문의 카드의 처음 연락을 목록에 옮긴다. 정의자도 강제 RLS를 받으므로 잠시 끈다(같은 트랜잭션).
ALTER TABLE crm.action_cards NO FORCE ROW LEVEL SECURITY;
UPDATE crm.action_cards SET contact_ids = ARRAY[contact_id] WHERE contact_id IS NOT NULL;
ALTER TABLE crm.action_cards FORCE ROW LEVEL SECURITY;
-- 옮겨 넣은 뒤에 건다 — 먼저 걸면 처음 연락이 있는 기존 카드가 모두 위반이라 055 DB에서 058이 23514로 멈춘다.
ALTER TABLE crm.action_cards
  ADD CONSTRAINT action_cards_contact_in_list CHECK (contact_id IS NULL OR contact_id = ANY (contact_ids));
CREATE INDEX action_cards_contact_ids ON crm.action_cards USING gin (contact_ids);

-- 목록의 연락은 같은 매장의 받은 연락이어야 한다(배열이라 FK를 걸 수 없어 트리거로 본다). 이미 든 연락은 빠지지 않는다.
CREATE FUNCTION crm.action_cards_contact_ids_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  missing integer;
BEGIN
  -- 처음 연락(contact_id)은 늘 목록에 든다. 지금 카드를 만드는 코드는 contact_id만 넘겨도 된다.
  IF NEW.contact_id IS NOT NULL AND NOT (NEW.contact_id = ANY (NEW.contact_ids)) THEN
    NEW.contact_ids := array_prepend(NEW.contact_id, NEW.contact_ids);
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT (NEW.contact_ids @> OLD.contact_ids) THEN
      RAISE EXCEPTION 'card contacts are append-only' USING ERRCODE = '23514', CONSTRAINT = 'action_cards_contact_ids_append_only';
    END IF;
    IF NEW.contact_ids = OLD.contact_ids THEN
      RETURN NEW;
    END IF;
  END IF;
  IF cardinality(NEW.contact_ids) = 0 THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('app.shop_id', NEW.shop_id::text, true);
  -- 붙이는 연락을 잠가 말소(erase_inbound_contact의 FOR UPDATE)와 엇갈리지 않게 하고, 이미 말소된 연락은 없는 것으로 센다.
  PERFORM 1 FROM crm.inbound_contact i WHERE i.shop_id = NEW.shop_id AND i.id = ANY (NEW.contact_ids) ORDER BY i.id FOR SHARE;
  SELECT count(*) INTO missing FROM unnest(NEW.contact_ids) c(id)
   WHERE NOT EXISTS (SELECT 1 FROM crm.inbound_contact i WHERE i.shop_id = NEW.shop_id AND i.id = c.id AND i.erased_at IS NULL);
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  IF missing > 0 THEN
    RAISE EXCEPTION 'card contact not in this shop' USING ERRCODE = '23503', CONSTRAINT = 'action_cards_contact_ids_same_shop';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.action_cards_contact_ids_guard() FROM PUBLIC;
CREATE TRIGGER action_cards_contact_ids_guard BEFORE INSERT OR UPDATE OF contact_ids, contact_id ON crm.action_cards
  FOR EACH ROW EXECUTE FUNCTION crm.action_cards_contact_ids_guard();

-- 3) 종류마다 쓰는 칸. 050의 예약·문의 규칙에 변경·취소를 더하고, 새 종류 셋은 따로 건다.
--    customer_link   : 이미 캘린더에 들어간 예약을 가리킨다(예약 칸 필수). 만료 = 예약 시각 + 24시간.
--    follow_up·command_confirm : 예약·연락 없음, 만료 없음(원장이 풀 때까지 남는다).
--    변경·취소 카드는 대상 예약이 정해졌을 때만 target 칸을 채운다(후보가 여럿이면 원장이 고른다).
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_columns_by_kind;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_columns_by_kind CHECK ((CASE
  WHEN kind IN ('completion_cycle', 'sms_follow_up', 'choice') THEN
    customer_id IS NOT NULL AND appointment_id IS NOT NULL AND appointment_version IS NOT NULL
    AND contact_id IS NULL AND payload IS NULL AND expires_at IS NULL AND cardinality(contact_ids) = 0
    AND target_appointment_id IS NULL
  ELSE
    source_action_card_id IS NULL AND source_sms_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL
    AND conflicting_customer_id IS NULL AND initial_deduction IS NULL
    AND jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'summary') = 'string'
    AND jsonb_typeof(payload->'receivedAt') = 'string'
    AND CASE
      WHEN kind IN ('booking_registration', 'inquiry') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND expires_at IS NOT NULL AND target_appointment_id IS NULL
      WHEN kind IN ('booking_change', 'booking_cancel') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND expires_at IS NOT NULL
      WHEN kind = 'customer_link' THEN
        appointment_id IS NOT NULL AND appointment_version IS NOT NULL AND expires_at IS NOT NULL
        AND target_appointment_id IS NULL
      WHEN kind IN ('follow_up', 'command_confirm') THEN
        appointment_id IS NULL AND appointment_version IS NULL AND contact_id IS NULL AND cardinality(contact_ids) = 0
        AND expires_at IS NULL AND target_appointment_id IS NULL
    END
END) IS TRUE);

-- 050의 완료 계열 칸 검사는 새 종류에서 NULL이 되어 걸린다 — 새 종류는 위 검사가 맡도록 맨 앞 목록만 넓힌다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_kind_payload_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_kind_payload_check CHECK (kind IN (
  'booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link', 'follow_up', 'command_confirm')
  OR (CASE kind
  WHEN 'completion_cycle' THEN appointment_start_at IS NOT NULL AND appointment_duration_min IS NOT NULL
    AND source_action_card_id IS NULL AND follow_up_reason IS NULL AND confirmed_deduction IS NULL AND conflicting_customer_id IS NULL
    AND source_sms_id IS NULL
  WHEN 'sms_follow_up' THEN source_action_card_id IS NOT NULL AND conflicting_customer_id IS NULL AND CASE
    WHEN follow_up_reason = 'phone_changed' THEN source_sms_id IS NOT NULL AND confirmed_deduction IS NULL
    WHEN follow_up_reason IN ('missing_phone', 'invalid_phone', 'missing_template', 'invalid_template') THEN source_sms_id IS NULL
      AND CASE confirmed_deduction->>'kind'
        WHEN 'none' THEN true
        WHEN 'amount' THEN confirmed_deduction->>'amount' ~ '^[1-9][0-9]*$' AND confirmed_deduction->>'walletBalance' ~ '^-?[0-9]+$'
        WHEN 'sessions' THEN confirmed_deduction->>'sessions' ~ '^[1-9][0-9]*$'
          AND confirmed_deduction->>'remainingSessions' ~ '^-?[0-9]+$' AND btrim(confirmed_deduction->>'passName') <> ''
      END
  END
  WHEN 'choice' THEN source_action_card_id IS NOT NULL AND follow_up_reason = 'merge_customers'
    AND conflicting_customer_id <> customer_id AND confirmed_deduction IS NULL AND source_sms_id IS NULL
END) IS TRUE);

-- 4) 시스템이 닫은 이유에 대체·만료를 더한다(문의 뒤 예약 카드, 네이버 확정이 신청 카드를 대신함, 만료 시각 지남).
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_dismiss_reason_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_dismiss_reason_check CHECK (dismiss_reason IN (
  'user', 'rescheduled', 'status_changed', 'recording_hidden', 'reverted', 'sms_opt_out', 'phone_changed', 'deduction_cancelled',
  'superseded', 'expired'));

-- 4-1) 원장 치우기(대기 → 치우는 중 3초 → 치움(user))를 완료 카드만이 아니라 모든 종류에 연다(023은 완료 카드만).
--      전이 순서는 023 guard_card_dismissal 트리거가 종류와 상관없이 그대로 지킨다.
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_undo_until_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_undo_until_check
  CHECK (CASE
    WHEN status = 'dismissing' THEN undo_until IS NOT NULL
    WHEN status = 'dismissed' AND dismiss_reason = 'user' THEN true
    ELSE undo_until IS NULL
  END);
-- 1분 틱(bv_system)의 치우기 확정도 모든 종류로. 미뤄 둔 완료 카드 다시 열기는 지금처럼 완료 카드만.
DROP POLICY system_card_transitions ON crm.action_cards;
CREATE POLICY system_card_transitions ON crm.action_cards AS RESTRICTIVE FOR UPDATE TO bv_system
  USING ((kind = 'completion_cycle' AND status = 'dismissed' AND dismiss_reason = 'rescheduled')
    OR (status = 'dismissing' AND undo_until < clock_timestamp()))
  WITH CHECK ((status = 'dismissed' AND dismiss_reason = 'user' AND undo_until IS NOT NULL AND resolved_at IS NOT NULL)
    OR (kind = 'completion_cycle' AND initial_deduction IS NOT NULL AND status = 'pending' AND dismiss_reason IS NULL
      AND resolved_at IS NULL AND EXISTS (
        SELECT 1 FROM crm.appointment a
         WHERE a.shop_id = action_cards.shop_id AND a.id = action_cards.appointment_id
           AND a.status = 'scheduled' AND a.customer_id = action_cards.customer_id
           AND a.cycle_seq = action_cards.cycle_seq AND a.version = action_cards.appointment_version)));

-- 5) 색인.
DROP INDEX crm.action_cards_pending_home;
CREATE INDEX action_cards_pending_home ON crm.action_cards (shop_id, created_at, id)
  WHERE status = 'pending' AND kind NOT IN ('completion_cycle', 'sms_follow_up', 'choice');
-- 한 연락에서 카드가 여러 장 나올 수 있다(D-90: 날짜 셋 → 카드 셋). 연락과 행동 열쇠(payload.actionKey)마다 대기 카드 한 장.
DROP INDEX crm.action_cards_one_pending_by_contact;
CREATE UNIQUE INDEX action_cards_one_pending_by_contact_action ON crm.action_cards
  (shop_id, contact_id, (coalesce(payload->>'actionKey', '')))
  WHERE contact_id IS NOT NULL AND status = 'pending';
-- 자동 등록된 예약 하나에 대기 중인 손님 묻기 카드는 한 장. 닫힌 뒤에는 같은 예약에 다시 만들 수 있게
-- 025의 회차당 한 장(one_per_cycle)에서 손님 묻기를 뺀다.
DROP INDEX crm.action_cards_one_per_cycle;
CREATE UNIQUE INDEX action_cards_one_per_cycle ON crm.action_cards (shop_id, kind, appointment_id, cycle_seq)
  WHERE kind NOT IN ('sms_follow_up', 'customer_link');
CREATE UNIQUE INDEX action_cards_one_pending_customer_link ON crm.action_cards (shop_id, appointment_id)
  WHERE kind = 'customer_link' AND status = 'pending';
-- 후속 조치는 이유마다(로그인·2단계) 한 장, 반영 실패는 작업마다 한 장.
CREATE UNIQUE INDEX action_cards_one_pending_follow_up ON crm.action_cards
  (shop_id, (payload->>'reason'), (coalesce(payload->>'jobId', '')))
  WHERE kind = 'follow_up' AND status = 'pending';

-- 6) 권한. 앱 서버가 새 종류 카드를 만든다(받은 연락 처리·네이버 작업 결과·원장 명령).
DROP POLICY app_insert_cards ON crm.action_cards;
CREATE POLICY app_insert_cards ON crm.action_cards AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link',
                       'follow_up', 'command_confirm')
    OR (kind IN ('sms_follow_up', 'choice') AND EXISTS (
    SELECT 1 FROM crm.action_cards parent
    WHERE parent.shop_id = action_cards.shop_id AND parent.id = action_cards.source_action_card_id
      AND parent.customer_id = action_cards.customer_id AND parent.appointment_id = action_cards.appointment_id
      AND parent.cycle_seq = action_cards.cycle_seq AND parent.kind = 'completion_cycle'
      AND parent.status = CASE WHEN action_cards.kind = 'choice' THEN 'pending' ELSE 'resolved' END
  )));
GRANT INSERT (contact_ids, owner_dismiss_reason, target_appointment_id, target_seen_version, customer_id,
  appointment_id, appointment_version) ON crm.action_cards TO bv_app;
GRANT UPDATE (contact_ids, owner_dismiss_reason, target_appointment_id, target_seen_version) ON crm.action_cards TO bv_app;

-- 7) 카드 결과(035)는 예약·문의만 받았다. 변경·취소·손님 묻기를 더한다(후속 조치·명령 승인은 수락률에 넣지 않는다).
ALTER TABLE crm.card_outcomes DROP CONSTRAINT card_outcomes_card_kind_check;
ALTER TABLE crm.card_outcomes ADD CONSTRAINT card_outcomes_card_kind_check
  CHECK (card_kind IN ('booking', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link'));

-- 8) 말소 보호(056)를 카드의 연락 목록까지 넓힌다. 카드가 닫혀도 근거 연락은 지우지 않는다(정본 보관 기한 90일).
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
  IF EXISTS (SELECT 1 FROM crm.action_cards a
              WHERE a.shop_id = p_shop AND a.contact_ids @> ARRAY[p_contact]) THEN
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
    INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, reason_code, expires_at)
    VALUES (p_shop, erased_trace, 'contact.erased', 'ok', 'system', 'contact', p_contact, p_reason, NULL);
  END IF;
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  RETURN erased_trace IS NOT NULL;
END
$$;
