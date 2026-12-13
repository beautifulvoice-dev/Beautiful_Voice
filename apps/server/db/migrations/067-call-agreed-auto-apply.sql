-- v2.6.2: 통화로 날짜·시각을 정한 예약도 수락 없이 캘린더에 넣을 자리(M11 바로 반영, 059 네이버 확정과 나란히).
-- 넣을지 말지는 서버 판정 코드가 정한다(ADR-0002 Tier 1). DB는 마지막 문만 지킨다:
--   1) 매장 스위치 call_agreed_auto_apply(기본 꺼짐). 정본 D1(D-05)대로 원장이 설정에서 직접 켜고 끈다(앱 서버). 운영 명령도 켤 수 있다.
--      범위는 정본 D1보다 좁다: 통화로 정한 예약만(파일럿 기록상 문자·카카오톡은 고침이 잦아 아래 2)가 막는다).
--   2) 수락 없는 등록은 네이버 확정, 또는 근거 통화·고객·24시간 되돌리기가 모두 있는 통화 건만. 문자·카카오톡은 막는다.
--   3) 통화 한 건에 자동 등록 예약 하나. 되돌린 뒤에도 같은 통화로 다시 넣지 못한다.
--   4) 근거 연락의 채널은 출처와 같다(통화 건은 통화, 네이버 건은 네이버 알림).
-- 근거 통화의 말소 보호는 061(erase_inbound_contact가 auto_applied_contact_id를 본다)이 출처를 가리지 않고 맡는다.

-- 1) 매장 스위치. 앱 서버 읽기는 crm.shop 표 SELECT로 이미 된다(061에서 네이버 스위치 칸 GRANT를 같은 이유로 걷었다).
--    앱 서버 고치기는 shop_scope RLS로 자기 매장만. 켜고 끈 기록은 설정 API가 event_log에 남긴다.
ALTER TABLE crm.shop ADD COLUMN call_agreed_auto_apply boolean NOT NULL DEFAULT false;
GRANT UPDATE (call_agreed_auto_apply) ON crm.shop TO bv_app, bv_provision;

-- 2) 수락 없는 등록의 출처.
ALTER TABLE crm.appointment DROP CONSTRAINT appointment_auto_applied_is_naver;
ALTER TABLE crm.appointment ADD CONSTRAINT appointment_auto_applied_source CHECK (
  auto_applied_at IS NULL
  -- 네이버 확정(059 그대로).
  OR (created_source = 'naver' AND naver_booking_key IS NOT NULL AND auto_applied_contact_id IS NOT NULL)
  -- 통화 합의: 근거 통화, 정해진 고객, 24시간 되돌리기. 고객 없는 예약은 여전히 네이버만(appointment_customer_or_naver_guest).
  OR (created_source = 'call' AND naver_booking_key IS NULL AND auto_applied_contact_id IS NOT NULL
      AND customer_id IS NOT NULL AND revertible_until IS NOT NULL));

-- 3) 통화 한 건에 자동 등록 하나. 네이버 색인과 달리 상태를 보지 않는다 — 되돌린 통화 건이 재처리로 되살아나면 안 된다.
CREATE UNIQUE INDEX appointment_one_per_call_contact ON crm.appointment (shop_id, auto_applied_contact_id)
  WHERE created_source = 'call' AND auto_applied_at IS NOT NULL;

-- 4) 근거 연락의 채널이 출처와 같아야 한다(#303 🔴): 네이버 확정은 네이버 알림, 통화 합의는 통화. 복합 FK는 매장과 id만 본다.
--    앱 서버는 연락 채널을 FK 너머로 못 보므로 정의자 함수로 본다. 없는 연락은 FK가 23503으로 거절한다.
CREATE FUNCTION crm.appointment_auto_applied_channel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  contact_channel text;
BEGIN
  PERFORM set_config('app.shop_id', NEW.shop_id::text, true);
  SELECT c.channel INTO contact_channel FROM crm.inbound_contact c WHERE c.shop_id = NEW.shop_id AND c.id = NEW.auto_applied_contact_id;
  PERFORM set_config('app.shop_id', coalesce(previous_shop, ''), true);
  IF contact_channel IS DISTINCT FROM NEW.created_source::text AND contact_channel IS NOT NULL THEN
    RAISE EXCEPTION 'auto-applied contact channel must match the source' USING ERRCODE = '23514',
      CONSTRAINT = 'appointment_auto_applied_channel';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.appointment_auto_applied_channel() FROM PUBLIC;
CREATE TRIGGER appointment_auto_applied_channel BEFORE INSERT ON crm.appointment
  FOR EACH ROW WHEN (NEW.auto_applied_at IS NOT NULL AND NEW.auto_applied_contact_id IS NOT NULL)
  EXECUTE FUNCTION crm.appointment_auto_applied_channel();
