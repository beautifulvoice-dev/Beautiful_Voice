-- v2.6.2 A0-4: 네이버에서 이미 확정된 예약을 수락 없이 캘린더에 넣는 자리(v2.6.2 결정 1-1, #103).
-- 손님 연락으로 생긴 일 가운데 수락 없이 들어가는 것은 이것 하나다. 넣는 일은 서버 판정 코드가 예약 도메인 서비스로 한다(ADR-0002).
-- 네이버 알림에는 번호가 없어 손님을 자동으로 정하지 않는다. 예약은 알림 속 이름(guest_name)만 가진 채 들어가고,
-- 원장이 손님 묻기 카드(customer_link)에서 고객을 정하면 customer_id를 채우고 guest_name을 비운다(ISS-262-04 A안).
-- 24시간 되돌리기는 037의 revertible_until을 그대로 쓴다. 되돌리면 상태가 voided다(008에 이미 있음).

ALTER TABLE crm.appointment
  -- 같은 네이버 예약을 알아보는 열쇠. 알림에 예약 번호가 없어 (다듬은 이름, 시작 시각, 다듬은 시술명)으로 서버가 만든 HMAC.
  -- 네이버 앱 두 곳에서 같은 확정이 와도 예약은 한 건이다.
  ADD COLUMN naver_booking_key bytea CHECK (octet_length(naver_booking_key) = 32),
  -- 수락 없이 들어간 시각. 수락률 숫자에서 따로 센다.
  ADD COLUMN auto_applied_at timestamptz,
  -- 근거가 된 네이버 확정 알림.
  ADD COLUMN auto_applied_contact_id uuid,
  -- 손님을 아직 못 정한 네이버 예약의 알림 속 이름. 고객을 새로 만들지 않는다.
  ADD COLUMN guest_name text CHECK (char_length(btrim(guest_name)) BETWEEN 1 AND 40),
  ADD CONSTRAINT appointment_auto_applied_contact_fkey FOREIGN KEY (shop_id, auto_applied_contact_id)
    REFERENCES crm.inbound_contact (shop_id, id);

-- 고객 없는 예약은 네이버 자동 등록에만. 고객을 정하면 알림 속 이름은 비운다.
ALTER TABLE crm.appointment ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE crm.appointment
  ADD CONSTRAINT appointment_customer_or_naver_guest CHECK (
    customer_id IS NOT NULL OR (created_source = 'naver' AND auto_applied_at IS NOT NULL AND guest_name IS NOT NULL)),
  ADD CONSTRAINT appointment_guest_only_without_customer CHECK (guest_name IS NULL OR customer_id IS NULL),
  ADD CONSTRAINT appointment_auto_applied_is_naver CHECK (
    auto_applied_at IS NULL OR (created_source = 'naver' AND naver_booking_key IS NOT NULL AND auto_applied_contact_id IS NOT NULL));

-- 살아 있는 네이버 예약 하나에 캘린더 예약 하나. 되돌렸거나 취소한 예약은 다시 들어올 수 있다.
CREATE UNIQUE INDEX appointment_one_per_naver_booking ON crm.appointment (shop_id, naver_booking_key)
  WHERE naver_booking_key IS NOT NULL AND status NOT IN ('voided', 'cancelled');
-- 홈 "최근 등록한 예약" 목록의 네이버 자동 등록 건.
CREATE INDEX appointment_auto_applied_recent ON crm.appointment (shop_id, auto_applied_at DESC, id)
  WHERE auto_applied_at IS NOT NULL;

-- 원본 칸: 넣을 때만. 앱 서버는 guest_name을 고치지 못한다 — 고객을 정하면(customer_id 고치기는 기존 권한) 아래 트리거가 비운다.
GRANT INSERT (naver_booking_key, auto_applied_at, auto_applied_contact_id, guest_name) ON crm.appointment TO bv_app;

-- 고객을 정하면 알림 속 이름을 비우고, 한 번 정한 고객은 다시 "고객 없음"으로 되돌리지 못한다
-- (customer_id = NULL과 guest_name을 한 문장에 보내 두 CHECK를 함께 통과하던 길을 막는다).
CREATE FUNCTION crm.appointment_link_guest() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.customer_id IS NOT NULL AND NEW.customer_id IS NULL THEN
    RAISE EXCEPTION 'a linked appointment cannot lose its customer' USING ERRCODE = '23514',
      CONSTRAINT = 'appointment_customer_stays_linked';
  END IF;
  IF NEW.customer_id IS NOT NULL THEN
    NEW.guest_name := NULL;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.appointment_link_guest() FROM PUBLIC;
CREATE TRIGGER appointment_link_guest BEFORE UPDATE OF customer_id, guest_name ON crm.appointment
  FOR EACH ROW EXECUTE FUNCTION crm.appointment_link_guest();

-- 예약 이력(053, 기한 없는 event_log, 운영자도 읽음)에는 알림 속 손님 이름을 남기지 않는다. 나머지는 053과 같다.
CREATE OR REPLACE FUNCTION crm.record_appointment_m1_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  history_type text := 'created';
  before_change jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.version = NEW.version THEN RETURN NEW; END IF;
    history_type := CASE WHEN OLD.status IS DISTINCT FROM NEW.status THEN 'status_changed' ELSE 'updated' END;
    before_change := to_jsonb(OLD) - 'occupied' - 'guest_name';
  END IF;

  INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, expires_at, detail)
  VALUES (NEW.shop_id, gen_random_uuid(), 'appointment_history', history_type, 'system', 'appointment', NEW.id, NULL,
          jsonb_build_object('version', NEW.version, 'before', before_change, 'after', to_jsonb(NEW) - 'occupied' - 'guest_name'));
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.record_appointment_m1_event() FROM PUBLIC;
GRANT SELECT (naver_booking_key, auto_applied_at, auto_applied_contact_id, guest_name) ON crm.appointment TO bv_ai_executor;

-- 매장 스위치: 네이버 확정 자동 등록(기본 켜짐). 끄면 확정 알림도 카드로 묻는다. 사고 때 운영자가 끈다.
ALTER TABLE crm.shop ADD COLUMN naver_confirmed_auto_apply boolean NOT NULL DEFAULT true;
GRANT SELECT (naver_confirmed_auto_apply) ON crm.shop TO bv_app;
GRANT UPDATE (naver_confirmed_auto_apply) ON crm.shop TO bv_provision;
