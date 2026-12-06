-- B8 행동 기록(M12-R11·R12·R13): 누가(행위자), 어느 채널에서, 무엇을(대상), 무엇이 무엇으로(전후 참조),
-- 왜(근거 코드·규칙 판), 얼마나 걸려(걸린 시간) 바꿨는지 남긴다. 받은 연락에서 시작한 흐름은 연락 ID를 trace로 쓴다.
-- 기록에 이름·번호·원문을 넣지 않는다(ST-M12-18): 참조는 종류·ID·버전만, 근거는 짧은 코드만 받는다.
-- 기존 사건(완료 카드·사후 문자)은 새 칸 없이 그대로 남길 수 있게 모두 비워도 된다.
-- 028·029는 열린 PR이 쓰고 있어 030을 쓴다. 실행기는 이름 순으로 아직 안 돌린 파일만 돌린다.
-- ASSUMPTION: contact_id는 공통 연락 표(주드 B2)가 머지되면 복합 FK로 잇는다. 지금은 참조 칸만 둔다.

-- 출처 열 값(M12-R8) 열 가지. 예약·고객·기록·차단의 출처와 행동 기록의 채널이 이 하나를 같이 쓴다.
-- 코드 쪽 정의는 src/common/source-channel.ts. 둘 중 하나를 바꾸면 다른 하나도 바꾼다.
CREATE DOMAIN crm.source_channel AS text CHECK (VALUE IN (
  'web_manual', 'app_manual', 'voice', 'sms', 'naver', 'naver_talktalk', 'call', 'kakao', 'csv', 'onboarding'));

CREATE FUNCTION crm.is_action_log_ref(ref jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  -- 칸이 SQL NULL이면 통과. 값이 있으면 검사가 꼭 TRUE여야 한다 — kind가 없거나 JSON null이면 IN이 NULL이 돼
  -- CHECK를 그냥 통과하므로 coalesce로 FALSE로 바꾼다.
  SELECT ref IS NULL OR coalesce(
    jsonb_typeof(ref) = 'object'
    AND ref - 'kind' - 'id' - 'version' = '{}'::jsonb
    AND ref->>'kind' IN ('contact', 'action_card', 'appointment', 'customer', 'customer_note',
                         'calendar_block', 'sms_message', 'wallet_entry', 'naver_job')
    AND coalesce(ref->>'id', '') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND (NOT ref ? 'version' OR (jsonb_typeof(ref->'version') = 'number' AND (ref->>'version')::numeric >= 1)),
    false)
$$;

ALTER TABLE crm.action_logs
  ADD COLUMN actor text CHECK (actor IN ('owner', 'system', 'agent', 'operator')),
  -- 카드의 채널은 그 카드를 만든 받은 연락의 채널이다(M12-R5).
  ADD COLUMN channel crm.source_channel,
  ADD COLUMN target_kind text CHECK (target_kind IN ('contact', 'action_card', 'appointment', 'customer', 'customer_note',
                                                     'calendar_block', 'sms_message', 'wallet_entry', 'naver_job')),
  ADD COLUMN target_id uuid,
  ADD COLUMN contact_id uuid,
  ADD COLUMN before_ref jsonb CHECK (crm.is_action_log_ref(before_ref)),
  ADD COLUMN after_ref jsonb CHECK (crm.is_action_log_ref(after_ref)),
  ADD COLUMN reason_code text CHECK (reason_code ~ '^[a-z][a-z0-9_.]{0,63}$'),
  ADD COLUMN rule_version text CHECK (rule_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'),
  ADD COLUMN elapsed_ms integer CHECK (elapsed_ms >= 0),
  ADD CONSTRAINT action_logs_target_pair CHECK ((target_kind IS NULL) = (target_id IS NULL));

-- 하루 숫자(A4)·평가셋(B16)이 받은 연락 단위로 모은다.
CREATE INDEX action_logs_by_contact ON crm.action_logs (shop_id, contact_id, recorded_at)
  WHERE contact_id IS NOT NULL;

GRANT INSERT (actor, channel, target_kind, target_id, contact_id, before_ref, after_ref, reason_code, rule_version, elapsed_ms)
  ON crm.action_logs TO bv_app, bv_system;
GRANT SELECT (actor, channel, target_kind, target_id, contact_id, before_ref, after_ref, reason_code, rule_version, elapsed_ms)
  ON crm.action_logs TO bv_system, bv_ops;
