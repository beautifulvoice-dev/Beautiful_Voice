-- v2.6.2 A0-5: 네이버 관리 화면 자동화(browser 묶음)의 연결·작업 표. 표는 둘만 늘린다(ADR-0010).
--   naver_connection: 매장마다 한 줄. 동의, 로그인 상태(암호문 저장 키만), 쓰기 방식.
--   naver_job: 네이버에 할 일의 대기 줄. 우리가 막은 시간 칸 장부(명세 초안의 naver_slot_hold 표)는 작업의 held_slots 칸으로 둔다.
-- 손님 이름·번호·메모·비밀번호·화면 글은 어느 칸에도 넣지 않는다. 로그인 상태 본문은 DB 밖(파일 저장소)에 있다.
-- 검증 전(ISS-262-06) 기본값: 쓰기 방식 off — 네이버에 쓰지 않는다. 시험 계정만 test_account.
-- 기록(event_log)은 표 그대로 쓴다: 'naver.job_result'는 target_kind 'naver_job'(030에 있음)·target_id 작업 id로 남겨 detail이 필요 없다.

-- 1) 연결.
CREATE TABLE crm.naver_connection (
  shop_id uuid PRIMARY KEY REFERENCES crm.shop (id),
  status text NOT NULL DEFAULT 'not_connected' CHECK (status IN (
    'not_connected', 'consented', 'login_pending', 'two_factor_pending', 'connected', 'relogin_required')),
  -- off: 알림 읽기만(기본). test_account: 시험 계정·가상 화면. live: 실제 매장 계정(검증 뒤).
  write_mode text NOT NULL DEFAULT 'off' CHECK (write_mode IN ('off', 'test_account', 'live')),
  login_method text CHECK (login_method IN ('qr', 'remote_screen')),
  -- 동의서 글의 SHA-256과 시각, 누가 동의했는지만.
  consent_version text CHECK (consent_version ~ '^[0-9a-f]{64}$'),
  consented_at timestamptz,
  consented_by uuid,
  -- 로그인 상태 암호문의 저장 키. 본문은 실행기만 푼다.
  state_ref text CHECK (char_length(state_ref) BETWEEN 1 AND 512),
  state_saved_at timestamptz,
  login_started_at timestamptz,
  login_expires_at timestamptz,
  connected_at timestamptz,
  last_verified_at timestamptz,
  blocked_reason text CHECK (blocked_reason IN ('wall_login', 'wall_captcha', 'wall_two_factor')),
  disconnected_at timestamptz,
  -- 네이버 예약 시간 단위(분). 막는 시간을 이 단위 바깥쪽으로 넓힌다.
  slot_minutes integer NOT NULL DEFAULT 30 CHECK (slot_minutes IN (10, 15, 20, 30, 60)),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT naver_connection_consent_pair CHECK ((consent_version IS NULL) = (consented_at IS NULL)),
  -- 동의 없이는 로그인 단계로 못 간다.
  CONSTRAINT naver_connection_consent_first CHECK (status = 'not_connected' OR consented_at IS NOT NULL),
  -- 연결됐으면 로그인 상태가 있고, 연결 전·끊음이면 없다.
  CONSTRAINT naver_connection_state_by_status CHECK (
    (status <> 'connected' OR state_ref IS NOT NULL) AND (status NOT IN ('not_connected', 'consented') OR state_ref IS NULL)),
  CONSTRAINT naver_connection_blocked_reason CHECK ((status = 'relogin_required') = (blocked_reason IS NOT NULL)),
  CONSTRAINT naver_connection_login_window CHECK (
    status NOT IN ('login_pending', 'two_factor_pending') OR login_expires_at IS NOT NULL)
);

-- 동의 기록은 지우지 않는다(새 판에 다시 동의하면 덮어쓴다). version·수정 시각을 올린다.
CREATE FUNCTION crm.naver_connection_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.consented_at IS NOT NULL AND NEW.consented_at IS NULL THEN
    RAISE EXCEPTION 'naver consent record is kept' USING ERRCODE = '23514', CONSTRAINT = 'naver_connection_consent_kept';
  END IF;
  IF NEW.shop_id IS DISTINCT FROM OLD.shop_id THEN
    RAISE EXCEPTION 'naver connection shop is fixed' USING ERRCODE = '23514', CONSTRAINT = 'naver_connection_shop_final';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.naver_connection_guard() FROM PUBLIC;
CREATE TRIGGER naver_connection_guard BEFORE UPDATE ON crm.naver_connection
  FOR EACH ROW EXECUTE FUNCTION crm.naver_connection_guard();

ALTER TABLE crm.naver_connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.naver_connection FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.naver_connection
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);

-- 앱 서버(원장 요청): 동의, 로그인 시작, 끊기만. 연결됨·다시 로그인 필요·2단계 대기는 못 만들고, 로그인 상태 키는 지우기만.
GRANT SELECT (shop_id, status, write_mode, login_method, consent_version, consented_at, login_started_at, login_expires_at,
  connected_at, last_verified_at, blocked_reason, disconnected_at, slot_minutes, version, updated_at)
  ON crm.naver_connection TO bv_app;
GRANT INSERT (shop_id) ON crm.naver_connection TO bv_app;
GRANT UPDATE (status, login_method, consent_version, consented_at, consented_by, login_started_at, login_expires_at,
  disconnected_at, state_ref, state_saved_at, connected_at, blocked_reason) ON crm.naver_connection TO bv_app;
CREATE POLICY app_owner_steps ON crm.naver_connection AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (true) WITH CHECK (status IN ('not_connected', 'consented', 'login_pending') AND state_ref IS NULL);
-- 배경 작업(로그인 결과·실행 결과 반영). 연결된 매장 목록만 매장 범위 없이 훑는다.
GRANT SELECT ON crm.naver_connection TO bv_system;
GRANT UPDATE (status, state_ref, state_saved_at, login_expires_at, connected_at, last_verified_at, blocked_reason)
  ON crm.naver_connection TO bv_system;
CREATE POLICY system_scan ON crm.naver_connection FOR SELECT TO bv_system USING (status = 'connected' AND write_mode <> 'off');
-- 운영 명령: 쓰기 방식과 시간 단위. 실제 매장 쓰기(live)는 검증 뒤에만 켠다.
GRANT SELECT (shop_id, status, write_mode, slot_minutes, version) ON crm.naver_connection TO bv_provision;
GRANT UPDATE (write_mode, slot_minutes) ON crm.naver_connection TO bv_provision;
-- 감독 읽기: 상태만. 로그인 상태 키는 주지 않는다.
CREATE POLICY supervisor_read ON crm.naver_connection FOR SELECT TO bv_ops USING (true);
GRANT SELECT (shop_id, status, write_mode, login_method, consented_at, connected_at, last_verified_at, blocked_reason,
  disconnected_at, slot_minutes, version, updated_at) ON crm.naver_connection TO bv_ops;

-- 2) 작업.
CREATE TABLE crm.naver_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  kind text NOT NULL CHECK (kind IN (
    'confirm_request', 'block_time', 'move_block', 'release_block', 'change_booking', 'cancel_booking')),
  -- 대상. 지워진 차단도 "풀기"의 대상이라 외래 키를 걸지 않는다(매장 범위는 RLS).
  target_kind text NOT NULL CHECK (target_kind IN ('appointment', 'calendar_block')),
  target_id uuid NOT NULL,
  target_version integer NOT NULL CHECK (target_version >= 1),
  -- <kind>:<target_kind>:<target_id>:<target_version>. 같은 값이 다시 오면 같은 작업이다.
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  -- 네이버에 맞출 시간(네이버 시간 단위로 넓힌 값)과, 옮기기·바꾸기의 원래 시간.
  slot_start_at timestamptz,
  slot_end_at timestamptz,
  previous_slot_start_at timestamptz,
  previous_slot_end_at timestamptz,
  -- 네이버 예약 번호(알림에 있었을 때만). 손님 식별 정보가 아니다.
  naver_booking_ref text CHECK (char_length(naver_booking_ref) BETWEEN 1 AND 64),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'running', 'succeeded', 'blocked', 'failed', 'superseded', 'resolved_manually')),
  reason_code text CHECK (reason_code IN (
    'wall_login', 'wall_captcha', 'wall_two_factor', 'unknown_dialog', 'target_not_found', 'ambiguous',
    'verify_failed', 'deadline_exceeded', 'attempts_exhausted', 'runner_error',
    'newer_state', 'disconnected', 'target_gone')),
  result_code text CHECK (result_code IN ('applied', 'already_applied', 'manual')),
  -- 막기 작업이 성공하면 실제로 막은 칸: [{"start": ISO, "preExisting": bool}]. 풀 때 "원래 막혀 있던 칸"은 건드리지 않는다.
  held_slots jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(held_slots) = 'array'),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  requested_at timestamptz NOT NULL,
  deadline_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  -- 멈춘 걸음 번호와 절차 판. 화면 글·사진은 남기지 않는다.
  failed_step integer CHECK (failed_step >= 1),
  recipe_version text CHECK (recipe_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'),
  elapsed_ms integer CHECK (elapsed_ms >= 0),
  trace_id uuid,
  -- 요청 확정을 일으킨 카드, 막힘·실패로 올린 후속 조치 카드.
  source_card_id uuid,
  follow_up_card_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, id),
  UNIQUE (shop_id, idempotency_key),
  FOREIGN KEY (shop_id, source_card_id) REFERENCES crm.action_cards (shop_id, id),
  FOREIGN KEY (shop_id, follow_up_card_id) REFERENCES crm.action_cards (shop_id, id),
  CONSTRAINT naver_job_target_by_kind CHECK (
    kind NOT IN ('confirm_request', 'change_booking', 'cancel_booking') OR target_kind = 'appointment'),
  CONSTRAINT naver_job_slots_by_kind CHECK ((CASE kind
    WHEN 'block_time' THEN slot_start_at IS NOT NULL AND slot_end_at IS NOT NULL AND previous_slot_start_at IS NULL
    WHEN 'release_block' THEN slot_start_at IS NOT NULL AND slot_end_at IS NOT NULL AND previous_slot_start_at IS NULL
    WHEN 'move_block' THEN slot_start_at IS NOT NULL AND slot_end_at IS NOT NULL
      AND previous_slot_start_at IS NOT NULL AND previous_slot_end_at IS NOT NULL
    WHEN 'change_booking' THEN slot_start_at IS NOT NULL AND previous_slot_start_at IS NOT NULL
    ELSE slot_start_at IS NOT NULL
  END) IS TRUE),
  CONSTRAINT naver_job_slot_order CHECK (slot_end_at IS NULL OR slot_end_at > slot_start_at),
  CONSTRAINT naver_job_deadline_for_confirm CHECK (kind <> 'confirm_request' OR deadline_at IS NOT NULL),
  CONSTRAINT naver_job_lease_when_running CHECK ((status = 'running') = (lease_until IS NOT NULL)),
  CONSTRAINT naver_job_reason_by_status CHECK (
    (status NOT IN ('blocked', 'failed', 'superseded') OR reason_code IS NOT NULL)
    AND (status <> 'blocked' OR reason_code IN ('wall_login', 'wall_captcha', 'wall_two_factor'))
    AND (status <> 'superseded' OR reason_code IN ('newer_state', 'disconnected', 'target_gone'))),
  CONSTRAINT naver_job_result_by_status CHECK ((CASE status
    WHEN 'succeeded' THEN result_code IN ('applied', 'already_applied')
    WHEN 'resolved_manually' THEN result_code = 'manual'
    ELSE result_code IS NULL
  END) IS TRUE),
  CONSTRAINT naver_job_held_only_when_succeeded CHECK (held_slots = '[]'::jsonb OR status = 'succeeded'),
  CONSTRAINT naver_job_finished_when_final CHECK (
    (status IN ('succeeded', 'failed', 'superseded', 'resolved_manually')) = (finished_at IS NOT NULL))
);

-- 실행기가 집을 차례, 임대가 지난 실행 중 작업, 설정 화면의 최근 작업.
CREATE INDEX naver_job_due ON crm.naver_job (next_attempt_at, shop_id, id) WHERE status = 'queued';
CREATE INDEX naver_job_leases ON crm.naver_job (lease_until) WHERE status = 'running';
CREATE INDEX naver_job_recent ON crm.naver_job (shop_id, created_at DESC, id);
-- 한 대상에 기다리는 작업은 하나. 실행 중인 작업은 끝까지 가므로 넣지 않는다.
CREATE UNIQUE INDEX naver_job_one_waiting_per_target ON crm.naver_job (shop_id, target_kind, target_id)
  WHERE status IN ('queued', 'blocked');
-- 대상의 마지막 성공 작업(막은 칸 찾기).
CREATE INDEX naver_job_succeeded_by_target ON crm.naver_job (shop_id, target_kind, target_id, finished_at DESC)
  WHERE status = 'succeeded';

-- 작업 정체는 못 바꾸고, 상태는 정해진 길로만. version을 올린다.
CREATE FUNCTION crm.naver_job_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (NEW.shop_id, NEW.kind, NEW.target_kind, NEW.target_id, NEW.target_version, NEW.idempotency_key, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.shop_id, OLD.kind, OLD.target_kind, OLD.target_id, OLD.target_version, OLD.idempotency_key, OLD.requested_at) THEN
    RAISE EXCEPTION 'naver job identity is immutable' USING ERRCODE = '23514', CONSTRAINT = 'naver_job_identity_final';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (CASE OLD.status
    WHEN 'queued' THEN NEW.status IN ('running', 'superseded', 'failed')
    WHEN 'running' THEN NEW.status IN ('succeeded', 'blocked', 'failed', 'queued')
    WHEN 'blocked' THEN NEW.status IN ('queued', 'failed', 'superseded', 'resolved_manually')
    WHEN 'failed' THEN NEW.status IN ('queued', 'resolved_manually')
    ELSE false
  END) THEN
    RAISE EXCEPTION 'naver job transition % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = '23514', CONSTRAINT = 'naver_job_transition';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.naver_job_guard() FROM PUBLIC;
CREATE TRIGGER naver_job_guard BEFORE UPDATE ON crm.naver_job
  FOR EACH ROW EXECUTE FUNCTION crm.naver_job_guard();

ALTER TABLE crm.naver_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.naver_job FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.naver_job
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);

-- 앱 서버(원장 요청): 읽기, 카드 수락 트랜잭션의 요청 확정 넣기, [다시 시도]·[직접 처리했어요]·끊기로 인한 대체.
GRANT SELECT ON crm.naver_job TO bv_app;
GRANT INSERT (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at, slot_end_at,
  naver_booking_ref, max_attempts, requested_at, deadline_at, next_attempt_at, trace_id, source_card_id)
  ON crm.naver_job TO bv_app;
CREATE POLICY app_insert_confirm_only ON crm.naver_job AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (kind = 'confirm_request' AND status = 'queued');
GRANT UPDATE (status, reason_code, result_code, attempts, next_attempt_at, finished_at) ON crm.naver_job TO bv_app;
CREATE POLICY app_owner_moves ON crm.naver_job AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (status IN ('queued', 'blocked', 'failed'))
  WITH CHECK (status IN ('queued', 'resolved_manually') OR (status = 'superseded' AND reason_code = 'disconnected'));
-- 배경 작업(계획기·실행 결과 반영): 넣기·고치기 전부, 지우기는 끝난 지 90일 지난 줄만. 매장마다 app.shop_id를 세우고 돈다.
GRANT SELECT, INSERT, UPDATE ON crm.naver_job TO bv_system;
GRANT DELETE ON crm.naver_job TO bv_system;
CREATE POLICY retain_90_days ON crm.naver_job AS RESTRICTIVE FOR DELETE TO bv_system
  USING (finished_at IS NOT NULL AND finished_at < clock_timestamp() - interval '90 days');
-- 실행기가 집을 작업을 매장 범위 없이 찾는다(쓰기는 매장 범위로).
CREATE POLICY system_due_scan ON crm.naver_job FOR SELECT TO bv_system USING (status IN ('queued', 'running'));
CREATE POLICY supervisor_read ON crm.naver_job FOR SELECT TO bv_ops USING (true);
GRANT SELECT ON crm.naver_job TO bv_ops;
