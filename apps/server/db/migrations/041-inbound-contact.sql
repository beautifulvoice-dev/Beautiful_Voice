-- DB 정리 3단계: 앱이 보내는 받은 연락(녹음·문자·카톡 알림·통화) 원본을 한 표에 둔다.
-- 행동 기록 참조 종류 'contact'(030)와 card_outcomes.contact_id(035)가 가리키는 "받은 연락"이 이 표의 행이다.
-- 원본 칸은 만든 뒤 바꾸지 못한다(절대 규칙 6). 지금 전사본(transcript)·AI 정리(structured)·처리 상태만 고칠 수 있고,
-- 고친 내역은 행동 기록(action_logs → event_log)에 전후 값으로 남긴다. 별도 정정 표는 두지 않는다(DB 정리안 17개).
-- 녹음 파일은 DB에 넣지 않고 저장소 키(file_key)만 둔다. 039는 다른 PR(#243), 040은 #250이 쓴다.
CREATE TABLE crm.inbound_contact (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  -- 어느 기기 세션이 올렸는지. 서버가 만든 연락(웹 테스트 등)은 비어 있다.
  session_id uuid,
  -- 앱이 정한 연락 ID. 같은 매장에서 같은 값이 다시 오면 재전송이다(UNIQUE) — 녹음 하나가 두 번 들어가지 않는다.
  client_contact_id text NOT NULL CHECK (char_length(client_contact_id) BETWEEN 1 AND 128),
  channel crm.source_channel NOT NULL CHECK (channel IN ('voice', 'sms', 'kakao', 'naver', 'naver_talktalk', 'call')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- 상대 번호(숫자만). 원장 목소리 녹음처럼 상대가 없으면 비어 있다.
  counterpart_phone text CHECK (counterpart_phone ~ '^[0-9]{8,12}$'),
  file_key text CHECK (char_length(file_key) BETWEEN 1 AND 512),
  duration_ms integer CHECK (duration_ms >= 0),
  raw_text text CHECK (char_length(raw_text) <= 20000),
  -- 여기부터 고칠 수 있는 칸.
  transcript text CHECK (char_length(transcript) <= 50000),
  structured jsonb CHECK (structured IS NULL OR jsonb_typeof(structured) = 'object'),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'transcribed', 'structured', 'failed', 'ignored')),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (shop_id, id),
  UNIQUE (shop_id, client_contact_id),
  FOREIGN KEY (shop_id, session_id) REFERENCES crm.owner_session (shop_id, id),
  -- 녹음·통화는 파일, 문자·알림은 글이 있어야 한다. 빈 연락은 받지 않는다.
  CONSTRAINT inbound_contact_has_body CHECK (file_key IS NOT NULL OR raw_text IS NOT NULL),
  CONSTRAINT inbound_contact_audio_has_file CHECK (channel NOT IN ('voice', 'call') OR file_key IS NOT NULL)
);

-- 홈·연락 목록은 매장의 최근 연락부터, 처리 워커는 아직 처리 안 된 연락만 본다.
CREATE INDEX inbound_contact_recent ON crm.inbound_contact (shop_id, occurred_at DESC);
CREATE INDEX inbound_contact_pending ON crm.inbound_contact (shop_id, received_at) WHERE status IN ('received', 'transcribed');

-- 원본 칸 보호 + version·수정 시각 올림. 행 소유자·관리 역할도 원본은 못 바꾼다.
CREATE FUNCTION crm.inbound_contact_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (NEW.id, NEW.shop_id, NEW.session_id, NEW.client_contact_id, NEW.channel, NEW.occurred_at, NEW.received_at,
      NEW.counterpart_phone, NEW.file_key, NEW.duration_ms, NEW.raw_text)
     IS DISTINCT FROM
     (OLD.id, OLD.shop_id, OLD.session_id, OLD.client_contact_id, OLD.channel, OLD.occurred_at, OLD.received_at,
      OLD.counterpart_phone, OLD.file_key, OLD.duration_ms, OLD.raw_text) THEN
    RAISE EXCEPTION 'inbound contact original is immutable' USING ERRCODE = '23514', CONSTRAINT = 'inbound_contact_original_final';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.inbound_contact_guard() FROM PUBLIC;
CREATE TRIGGER inbound_contact_guard BEFORE UPDATE ON crm.inbound_contact
  FOR EACH ROW EXECUTE FUNCTION crm.inbound_contact_guard();

ALTER TABLE crm.inbound_contact ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbound_contact FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.inbound_contact
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);

-- 앱 서버: 원본은 넣기만, 고치기는 전사·정리·상태만. 지우지 않는다(원본 보관).
GRANT SELECT ON crm.inbound_contact TO bv_app;
GRANT INSERT (shop_id, session_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms, raw_text)
  ON crm.inbound_contact TO bv_app;
GRANT UPDATE (transcript, structured, status) ON crm.inbound_contact TO bv_app;
-- AI는 읽기만(절대 규칙 3).
GRANT SELECT ON crm.inbound_contact TO bv_ai_executor;
-- 운영자는 처리 상태만 본다 — 번호·본문·전사는 개인정보라 칸 권한에서 뺀다.
CREATE POLICY supervisor_read ON crm.inbound_contact FOR SELECT TO bv_ops USING (true);
GRANT SELECT (id, shop_id, session_id, channel, occurred_at, received_at, duration_ms, status, version, updated_at)
  ON crm.inbound_contact TO bv_ops;
