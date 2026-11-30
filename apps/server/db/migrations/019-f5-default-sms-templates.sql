-- F5 문자 양식(BEA-169, rev.3.1 §7.1): 지금 있는 매장에 기본 4종을 채운다.
-- 앱(bv_app)은 양식을 고치기만 하고 만들 수 없다(018 권한). 그래서 매장 개설 전에 생긴 매장은 여기서 한 번 채운다.
-- 새 매장은 매장 개설(S1, bv_provision)이 같은 4종을 만든다. 이미 있는 칸은 건드리지 않는다.
-- ASSUMPTION: 명세에 기본 문구 원문이 없어, 문자 양식 화면(#109)의 시안 문구를 쓴다. PM 확정 문구가 오면 새 매장 개설에 반영한다.
-- The migration runner wraps this in a transaction. Only the table owner bypasses RLS here.
ALTER TABLE crm.shop NO FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.sms_templates NO FORCE ROW LEVEL SECURITY;

INSERT INTO crm.sms_templates (shop_id, template_key, body)
SELECT shop.id, defaults.template_key, defaults.body
  FROM crm.shop
 CROSS JOIN (VALUES
   ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} {메뉴} 예약 안내드립니다.'),
   ('post_session', E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 관리 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.'),
   ('post_amount', '[{매장 이름}] {고객 이름}님, 오늘 {오늘 차감 금액} 차감 후 잔액 {지갑 잔액}입니다.'),
   ('post_general', '[{매장 이름}] {고객 이름}님, 오늘 방문해 주셔서 감사합니다.')
 ) AS defaults (template_key, body)
ON CONFLICT (shop_id, template_key) DO NOTHING;

ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.shop FORCE ROW LEVEL SECURITY;
