-- A1 매장 열기(M01 O-3, AC-O-3-1): 운영자 명령 한 번으로 매장·설정 행·기본 문자 양식·원장 자리·원장 초대를 만든다.
-- 원장 카카오 계정은 첫 로그인 전에는 모르므로, 원장 자리는 카카오 ID 없이 만들고 초대 링크로 묶는다(A1-2).
-- 초대 코드 원문은 DB에 두지 않는다. sha256 해시만 남긴다.
-- 028·029는 열린 PR, 030은 B8(#185)이 쓰고 있어 031을 쓴다.
-- ASSUMPTION: 초대 유효 기간 7일, 매장 이름 60자 이하 — 명세에 값이 없어 정한다(src/provisioning/open-shop.ts).

-- 기본 문자 양식 4종의 한 정의(정본 D-92·D-96·D-116, M7-R16). 기본 문구에는 메뉴·금액·"오늘"을 넣지 않는다 —
-- 메뉴가 빈 예약에도 그대로 나가게 하려는 것이다. 정본의 {날짜·시간}은 우리 렌더러의 {예약 날짜·시간}이다.
-- 사후 세 칸(횟수권·금액·일반)은 같은 사후 기본 문구를 쓴다. 꼬리말("문의 {원장 연락 번호}")은 원장 번호 칸(T1)이 생기면 더한다.
-- 기본 문구를 바꾸면 이 함수를 CREATE OR REPLACE 하고, 기존 매장은 아래처럼 "기본 그대로인 칸"만 고친다.
CREATE FUNCTION crm.default_sms_templates()
RETURNS TABLE (template_key text, body text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.'),
    ('post_session', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_amount', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.'),
    ('post_general', '[{매장 이름}] {고객 이름}님, 방문 감사합니다.')
$$;

-- 이미 있는 매장도 새 매장과 기본값이 같게 한다. 019·027 기본 문구와 한 글자도 다르지 않은 칸만 바꾸고,
-- 원장이 고친 문구는 건드리지 않는다(027과 같은 방식). version은 018 트리거가 올린다.
-- The migration runner wraps this in a transaction. Only the table owner bypasses RLS here.
ALTER TABLE crm.sms_templates NO FORCE ROW LEVEL SECURITY;
UPDATE crm.sms_templates t
   SET body = d.body, updated_at = clock_timestamp()
  FROM crm.default_sms_templates() d,
       (VALUES
         ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} {메뉴} 예약 안내드립니다.'),
         ('post_session', E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 관리 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.'),
         ('post_session', E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.'),
         ('post_amount', '[{매장 이름}] {고객 이름}님, 오늘 {오늘 차감 금액} 차감 후 잔액 {지갑 잔액}입니다.'),
         ('post_general', '[{매장 이름}] {고객 이름}님, 오늘 방문해 주셔서 감사합니다.')
       ) AS old_default (template_key, body)
 WHERE t.template_key = d.template_key
   AND t.template_key = old_default.template_key
   AND t.body = old_default.body;
ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY;
REVOKE EXECUTE ON FUNCTION crm.default_sms_templates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.default_sms_templates() TO bv_provision;

CREATE TABLE crm.owner_invite (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at > created_at),
  CHECK (used_at IS NULL OR revoked_at IS NULL)
);
-- 매장마다 살아 있는(안 쓰고 안 무효인) 초대는 하나뿐이다. 다시 발급하면 이전 것을 무효로 한다.
CREATE UNIQUE INDEX owner_invite_one_open ON crm.owner_invite (shop_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;

ALTER TABLE crm.owner_invite ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.owner_invite FORCE ROW LEVEL SECURITY;
CREATE POLICY provision_invite ON crm.owner_invite TO bv_provision
  USING (true) WITH CHECK (true);
-- 앱(bv_app)에는 권한을 주지 않는다. 초대를 쓰는 로그인(A1-2)은 그 PR에서 좁은 함수로 연다.
GRANT SELECT (id, shop_id, used_at, revoked_at), INSERT (shop_id, token_hash, expires_at), UPDATE (revoked_at)
  ON crm.owner_invite TO bv_provision;
