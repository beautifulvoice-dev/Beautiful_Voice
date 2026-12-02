-- S10 완료 카드 치우기(3초 실행 취소)·다시 열기.
-- pending → dismissing(undo_until = 서버 시각 + 3초) → dismissed(user). 기한 안에는 dismissing → pending.
-- dismissed(user)는 남은 undo_until로 "같은 치우기의 기한이 지났다"를 판정한다(undismiss의 UNDO_EXPIRED).

ALTER TABLE crm.action_cards ADD COLUMN undo_until timestamptz;

ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_status_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_status_check
  CHECK (status IN ('pending', 'dismissing', 'resolved', 'dismissed', 'failed'));
ALTER TABLE crm.action_cards DROP CONSTRAINT action_cards_check;
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_unsettled_check
  CHECK ((status IN ('pending', 'dismissing')) = (resolved_at IS NULL));
ALTER TABLE crm.action_cards ADD CONSTRAINT action_cards_undo_until_check
  CHECK (CASE
    WHEN status = 'dismissing' THEN kind = 'completion_cycle' AND undo_until IS NOT NULL
    WHEN status = 'dismissed' AND dismiss_reason = 'user' THEN true
    ELSE undo_until IS NULL
  END);

-- 치우는 중 카드도 같은 예약의 활성 카드다(자동 승격·다시 열기 경합 차단).
DROP INDEX crm.action_cards_one_active_completion_by_appointment;
CREATE UNIQUE INDEX action_cards_one_active_completion_by_appointment
  ON crm.action_cards (shop_id, appointment_id)
  WHERE kind = 'completion_cycle' AND status IN ('pending', 'dismissing');
CREATE INDEX action_cards_dismissing_by_shop ON crm.action_cards (shop_id, undo_until, id)
  WHERE status = 'dismissing';

-- 전이 가드: 역할과 관계없이 dismissing은 pending에서만, dismissed(user)는 dismissing에서만 들어간다.
-- 확정은 기한이 지난 뒤에만, undo_until을 바꾸지 않는다. dismissed(user)에서 나가는 길은 pending(다시 열기)뿐이다.
CREATE FUNCTION crm.guard_card_dismissal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.status = 'dismissing' AND OLD.status <> 'dismissing' AND OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'Only a pending card can be dismissed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'dismissed' AND NEW.dismiss_reason = 'user'
      AND NOT (OLD.status = 'dismissed' AND OLD.dismiss_reason = 'user') THEN
    IF OLD.status <> 'dismissing' OR NEW.undo_until IS DISTINCT FROM OLD.undo_until OR OLD.undo_until >= clock_timestamp() THEN
      RAISE EXCEPTION 'A user dismissal settles only after its undo window' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF OLD.status = 'dismissing' AND NEW.status = 'pending' AND OLD.undo_until < clock_timestamp() THEN
    RAISE EXCEPTION 'The undo window has passed' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'dismissed' AND OLD.dismiss_reason = 'user' AND NEW.status NOT IN ('dismissed', 'pending') THEN
    RAISE EXCEPTION 'A user-dismissed card can only be reopened' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.guard_card_dismissal() FROM PUBLIC;
CREATE TRIGGER guard_card_dismissal BEFORE UPDATE OF status ON crm.action_cards
  FOR EACH ROW EXECUTE FUNCTION crm.guard_card_dismissal();

-- 다시 열기도 현재 예약 스냅샷으로 갱신한다(보류 중 예약이 바뀌었어도 최신 값으로 다시 연다).
CREATE OR REPLACE FUNCTION crm.capture_completion_appointment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'completion_cycle' AND (TG_OP = 'INSERT' OR
      (OLD.status = 'dismissed' AND OLD.dismiss_reason IN ('rescheduled', 'user') AND NEW.status = 'pending')) THEN
    SELECT start_at, duration_min, menu_id INTO NEW.appointment_start_at, NEW.appointment_duration_min, NEW.appointment_menu_id
      FROM crm.appointment_m1 WHERE shop_id = NEW.shop_id AND id = NEW.appointment_id;
  END IF;
  RETURN NEW;
END
$$;

GRANT UPDATE (undo_until, initial_deduction) ON crm.action_cards TO bv_app;

-- 1분 틱(bv_system)은 기한 지난 치우기를 dismissed(user)로 확정할 수 있다. 제한 정책은 AND로 걸리므로 기존 정책을 전이별 OR로 바꾼다.
DROP POLICY system_resume_rescheduled_completion ON crm.action_cards;
CREATE POLICY system_card_transitions ON crm.action_cards AS RESTRICTIVE FOR UPDATE TO bv_system
  USING (kind = 'completion_cycle' AND (
    (status = 'dismissed' AND dismiss_reason = 'rescheduled')
    OR (status = 'dismissing' AND undo_until < clock_timestamp())))
  WITH CHECK (kind = 'completion_cycle' AND (
    (status = 'dismissed' AND dismiss_reason = 'user' AND undo_until IS NOT NULL AND resolved_at IS NOT NULL)
    OR (initial_deduction IS NOT NULL AND status = 'pending' AND dismiss_reason IS NULL AND resolved_at IS NULL
      AND EXISTS (
        SELECT 1 FROM crm.appointment_m1 a
         WHERE a.shop_id = action_cards.shop_id AND a.id = action_cards.appointment_id
           AND a.status = 'scheduled' AND a.customer_id = action_cards.customer_id
           AND a.cycle_seq = action_cards.cycle_seq AND a.version = action_cards.appointment_version))));
