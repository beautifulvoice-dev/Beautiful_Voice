-- QA S6-13: 기본 사후(횟수권) 문구 "오늘 {메뉴} 관리 받으시느라"는 메뉴 이름이 "윤곽 관리"면 "윤곽 관리 관리"로 나간다.
-- 019는 이미 적용된 매장이 있어 고치지 않고, 여기서 기본 문구 그대로인 칸만 "오늘 {메뉴} 받으시느라"로 바꾼다.
-- 원장이 한 글자라도 고친 문구는 건드리지 않는다(본문이 019 기본과 정확히 같을 때만).
-- version은 018 트리거가 올린다 — 문자 양식 화면을 열어 둔 채 저장하면 409 + 최신 문구를 받는다.
-- The migration runner wraps this in a transaction. Only the table owner bypasses RLS here.
ALTER TABLE crm.sms_templates NO FORCE ROW LEVEL SECURITY;

UPDATE crm.sms_templates
   SET body = E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.',
       updated_at = clock_timestamp()
 WHERE template_key = 'post_session'
   AND body = E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 관리 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.';

ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY;
