-- v2.6.2 A0-1: 받은 연락(049)에 앱 수집 칸을 더한다 — 방향·수집 길·거름 사유·판정 재시도·말소 시계.
-- 앱이 정본 서버(/api/app/*)로 올리는 글·통화가 이 표에 들어온다. 손님 연락으로 생긴 일은 전부 카드로 묻는다(v2.6.2 결정 1-1).
-- 원본 칸(049)은 그대로 못 바꾼다. 예외는 말소 하나 — crm.erase_inbound_contact만 본문·번호를 비운다.
-- 말소 보호(카드에 이어진 연락은 지우지 않음)는 지금 action_cards.contact_id만 본다. 카드 하나가 여러 연락을 잇는 칸은
-- 카드 마이그레이션(059 자리)에서 더하고 그때 이 함수를 바꾼다.

-- 1) 상태: 'context'(카드 없이 다음 판정의 맥락으로만 남김)를 더한다.
ALTER TABLE crm.inbound_contact DROP CONSTRAINT inbound_contact_status_check;
ALTER TABLE crm.inbound_contact ADD CONSTRAINT inbound_contact_status_check
  CHECK (status IN ('received', 'transcribed', 'structured', 'context', 'failed', 'ignored'));

-- 2) 칸. 원본 쪽(넣을 때 정하고 못 바꿈)과 처리 쪽(서버가 고침)을 나눠 둔다.
ALTER TABLE crm.inbound_contact
  -- 원본 쪽
  -- 원장이 보낸 글도 받는다(채팅+ 발신 수집의 전제).
  ADD COLUMN direction text NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
  -- 문자의 실제 전송 방식. 채팅+는 'rcs'. 문자가 아니면 비어 있다.
  ADD COLUMN transport text CHECK (transport IN ('sms', 'mms', 'rcs')),
  -- 폰의 어느 길로 올라왔나. 길이 다른 같은 글은 서버가 한 건으로 합친다(180초 창).
  ADD COLUMN capture_path text NOT NULL DEFAULT 'notification'
    CHECK (capture_path IN ('notification', 'sms_inbox', 'rcs_store', 'call_event', 'recording', 'share')),
  -- 폰 연락처에 저장된 번호인가(D-154). 고객 명단에 있는지는 서버가 따로 본다.
  ADD COLUMN is_saved_contact boolean NOT NULL DEFAULT false,
  -- 폰이 보여 준 상대 이름(연락처 이름·카카오 표시 이름). 이것만으로 고객을 잇지 않는다.
  ADD COLUMN sender_label text CHECK (char_length(sender_label) BETWEEN 1 AND 80),
  -- 말소 뒤에도 같은 연락의 재전송을 알아보는 열쇠. 매장별 비밀 키로 서버가 만든 HMAC-SHA-256.
  ADD COLUMN dedupe_hmac bytea CHECK (octet_length(dedupe_hmac) = 32),
  -- 받은 순간부터 카드·말소까지 잇는 난수(event_log.trace_id). 내용·상대와 무관하다.
  ADD COLUMN trace_id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- 처리 쪽
  -- 왜 카드가 안 됐나. 값 목록은 v2.6.2 agent 명세 2.2절.
  ADD COLUMN filter_reason text CHECK (filter_reason IN (
    'echo', 'outbound_context', 'sensitive_redacted',
    'spam_regex', 'spam_carrier', 'spam_finance', 'spam_public_alert', 'spam_delivery', 'spam_shopping',
    'kakao_group', 'kakao_no_booking_clue', 'naver_non_booking', 'naver_without_slot', 'naver_duplicate',
    'keyword_gate_no_llm', 'judged_non_booking', 'saved_non_customer_private',
    'roster_exception', 'roster_dismissed',
    'call_private', 'call_spam_or_ars', 'call_no_speech', 'call_log_only', 'call_confirmed_no_time',
    'call_late_past_start', 'call_withheld_or_unmatched', 'judge_unavailable', 'judge_failed_expired')),
  -- 판정이 끝난 시각. 말소 시계(판정 뒤 72시간)의 기준.
  ADD COLUMN judged_at timestamptz,
  -- 모델·받아쓰기 일시 실패의 재시도. 글 5회·통화 3회까지(서버 코드가 종류별 상한을 지킨다).
  ADD COLUMN judge_attempts smallint NOT NULL DEFAULT 0 CHECK (judge_attempts BETWEEN 0 AND 5),
  ADD COLUMN next_attempt_at timestamptz,
  -- 처리 중 표시. 기한이 지나면 뒷정리 작업이 다시 집는다.
  ADD COLUMN lease_until timestamptz,
  -- 말소 예정 시각. 카드·예약에 이어져 보호되는 연락은 비어 있다.
  ADD COLUMN purge_due_at timestamptz,
  -- 실제 말소 시각. crm.erase_inbound_contact만 채운다(앱 서버에 칸 권한 없음).
  ADD COLUMN erased_at timestamptz,
  -- 여러 말풍선으로 온 카카오 문의 한 건. 묶음의 첫 연락 id.
  ADD COLUMN bundle_id uuid,
  ADD CONSTRAINT inbound_contact_transport_only_sms CHECK (transport IS NULL OR channel = 'sms'),
  ADD CONSTRAINT inbound_contact_filter_closes CHECK (filter_reason IS NULL OR status IN ('context', 'ignored', 'failed')),
  ADD CONSTRAINT inbound_contact_erased_has_no_body CHECK (erased_at IS NULL OR (
    raw_text IS NULL AND transcript IS NULL AND file_key IS NULL AND structured IS NULL
    AND counterpart_phone IS NULL AND sender_label IS NULL)),
  ADD CONSTRAINT inbound_contact_bundle_same_shop FOREIGN KEY (shop_id, bundle_id) REFERENCES crm.inbound_contact (shop_id, id);

-- 049의 본문 필수·녹음 파일 필수는 말소된 행을 빼고 건다.
ALTER TABLE crm.inbound_contact DROP CONSTRAINT inbound_contact_has_body;
ALTER TABLE crm.inbound_contact ADD CONSTRAINT inbound_contact_has_body
  CHECK (erased_at IS NOT NULL OR file_key IS NOT NULL OR raw_text IS NOT NULL OR channel = 'call');
ALTER TABLE crm.inbound_contact DROP CONSTRAINT inbound_contact_audio_has_file;
ALTER TABLE crm.inbound_contact ADD CONSTRAINT inbound_contact_audio_has_file
  CHECK (erased_at IS NOT NULL OR channel <> 'voice' OR file_key IS NOT NULL);

CREATE UNIQUE INDEX inbound_contact_dedupe ON crm.inbound_contact (shop_id, dedupe_hmac) WHERE dedupe_hmac IS NOT NULL;
CREATE INDEX inbound_contact_retry ON crm.inbound_contact (next_attempt_at)
  WHERE status IN ('received', 'transcribed', 'failed') AND next_attempt_at IS NOT NULL AND erased_at IS NULL;
CREATE INDEX inbound_contact_purge_due ON crm.inbound_contact (purge_due_at) WHERE erased_at IS NULL AND purge_due_at IS NOT NULL;
-- 같은 상대의 최근 연락(카드 상세의 이력, 진행 중 대화 판단).
CREATE INDEX inbound_contact_thread ON crm.inbound_contact (shop_id, channel, counterpart_phone, occurred_at DESC)
  WHERE erased_at IS NULL AND counterpart_phone IS NOT NULL;

-- 3) 원본 보호(049)를 넓힌다. 새 원본 칸도 못 바꾸고, 말소된 행은 더 바뀌지 않는다.
--    말소 한 번(erased_at NULL → 값)만 본문·번호·이름·정리를 비울 수 있다. erased_at 칸 권한은 아래 함수(정의자)만 가진다.
CREATE OR REPLACE FUNCTION crm.inbound_contact_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  erasing boolean := OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL;
BEGIN
  IF OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'erased inbound contact is final' USING ERRCODE = '23514', CONSTRAINT = 'inbound_contact_original_final';
  END IF;
  IF (NEW.id, NEW.shop_id, NEW.session_id, NEW.client_contact_id, NEW.channel, NEW.occurred_at, NEW.received_at,
      NEW.duration_ms, NEW.direction, NEW.transport, NEW.capture_path, NEW.is_saved_contact, NEW.dedupe_hmac, NEW.trace_id)
     IS DISTINCT FROM
     (OLD.id, OLD.shop_id, OLD.session_id, OLD.client_contact_id, OLD.channel, OLD.occurred_at, OLD.received_at,
      OLD.duration_ms, OLD.direction, OLD.transport, OLD.capture_path, OLD.is_saved_contact, OLD.dedupe_hmac, OLD.trace_id)
     OR (NOT erasing AND (
       (NEW.counterpart_phone, NEW.raw_text, NEW.sender_label) IS DISTINCT FROM (OLD.counterpart_phone, OLD.raw_text, OLD.sender_label)
       -- 녹음 키: 통화 기록에 늦게 온 녹음만 한 번(NULL → 값).
       OR (NEW.file_key IS DISTINCT FROM OLD.file_key AND NOT (OLD.channel = 'call' AND OLD.file_key IS NULL))
       -- 전사: 처음 한 번만(NULL → 값).
       OR (NEW.transcript IS DISTINCT FROM OLD.transcript AND OLD.transcript IS NOT NULL))) THEN
    RAISE EXCEPTION 'inbound contact original is immutable' USING ERRCODE = '23514', CONSTRAINT = 'inbound_contact_original_final';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;

-- 4) 말소. 보존 작업(bv_system)이 매장마다 부른다. 카드에 이어진 연락은 지우지 않고 false를 돌려준다.
--    말소 사실은 기한 없는 기록(contact.erased, 사유 코드만)으로 남긴다. 손님 글은 기록에 넣지 않는다.
CREATE FUNCTION crm.erase_inbound_contact(p_shop uuid, p_contact uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  previous_shop text := current_setting('app.shop_id', true);
  erased_trace uuid;
BEGIN
  IF p_reason IS NULL OR p_reason !~ '^[a-z][a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'erase reason code required' USING ERRCODE = '22023';
  END IF;
  -- 정의자도 강제 RLS를 받는다. 이 매장 범위로만 읽고 쓴 뒤 원래 값으로 돌린다.
  PERFORM set_config('app.shop_id', p_shop::text, true);
  IF EXISTS (SELECT 1 FROM crm.action_cards a WHERE a.shop_id = p_shop AND a.contact_id = p_contact) THEN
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
REVOKE ALL ON FUNCTION crm.erase_inbound_contact(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.erase_inbound_contact(uuid, uuid, text) TO bv_system;

-- 5) 권한.
-- 앱 서버: 원본 칸은 넣기만, 처리 칸은 고친다. 말소 칸(erased_at)은 없다.
GRANT INSERT (direction, transport, capture_path, is_saved_contact, sender_label, dedupe_hmac)
  ON crm.inbound_contact TO bv_app;
GRANT UPDATE (filter_reason, judged_at, judge_attempts, next_attempt_at, lease_until, purge_due_at, bundle_id)
  ON crm.inbound_contact TO bv_app;
-- 보존 작업: 모든 매장의 말소 대상만 본다. 본문·번호·이름은 못 읽는다.
CREATE POLICY system_retention_read ON crm.inbound_contact FOR SELECT TO bv_system USING (true);
GRANT SELECT (id, shop_id, status, received_at, judged_at, purge_due_at, erased_at)
  ON crm.inbound_contact TO bv_system;
-- 운영자: 처리 상태 칸을 더 본다. 본문·번호·이름은 여전히 뺀다.
GRANT SELECT (direction, transport, capture_path, is_saved_contact, filter_reason, judged_at, judge_attempts,
  purge_due_at, erased_at, trace_id) ON crm.inbound_contact TO bv_ops;
