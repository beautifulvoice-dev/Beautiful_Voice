-- DB 정리 1단계: 쓰지 않는 006 옛 예약 표(crm.appointment)와 그 이력 표(crm.appointment_event)를 지운다.
-- 예약은 008 이후 crm.appointment_m1 하나만 쓴다(src/appointments-m1). 006·012·013은 고치지 않는다.
-- 039는 다른 PR(#243)이 쓰고 있어 040을 쓴다. migrate.cjs가 한 트랜잭션으로 돌려 어느 단계에서 실패해도 전부 되돌아간다.
-- 강제 RLS는 테이블 소유자에게도 걸린다 — 전 매장 행을 세는 동안만 끈다(015와 같은 방식). 바로 지우므로 다시 켜지 않는다.
ALTER TABLE crm.appointment NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.appointment_event NO FORCE ROW LEVEL SECURITY;

-- 1. 행이 하나라도 있으면 지우기 전에 멈춘다. 조용히 버리지 않는다.
DO $$
DECLARE
  appointments bigint;
  events bigint;
BEGIN
  SELECT count(*) INTO appointments FROM crm.appointment;
  SELECT count(*) INTO events FROM crm.appointment_event;
  IF appointments > 0 OR events > 0 THEN
    RAISE EXCEPTION 'legacy crm.appointment still has data: % appointment rows, % event rows (move or delete them and rerun)',
      appointments, events USING ERRCODE = '23514';
  END IF;
END
$$;

-- 2. 이력 표(옛 예약을 FK로 가리킴) → 옛 예약 표 순서로 지운다. 트리거·정책·권한·인덱스는 표와 함께 사라진다.
DROP TABLE crm.appointment_event;
DROP TABLE crm.appointment;

-- 3. 013 이력 트리거 함수는 옛 예약 표에만 붙어 있었다.
DROP FUNCTION crm.record_appointment_event();
