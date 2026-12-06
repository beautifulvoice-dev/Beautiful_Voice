-- A1 매장 열기(M01 O-3, AC-O-3-1): 운영자 명령 한 번으로 매장·설정 행·기본 문자 양식·원장 자리·원장 초대를 만든다.
-- 원장 카카오 계정은 첫 로그인 전에는 모르므로, 원장 자리는 카카오 ID 없이 만들고 초대 링크로 묶는다(A1-2).
-- 초대 코드 원문은 DB에 두지 않는다. sha256 해시만 남긴다.
-- 028·029는 열린 PR, 030은 B8(#185)이 쓰고 있어 031을 쓴다.
-- ASSUMPTION: 초대 유효 기간 7일, 매장 이름 60자 이하 — 명세에 값이 없어 정한다(src/provisioning/open-shop.ts).

-- 기본 문자 양식 4종의 한 정의. 019(기존 매장 채움)·027(사후 문구 수정)과 같은 최신 문구다.
-- 기본 문구를 바꾸면 이 함수를 CREATE OR REPLACE 하고, 기존 매장은 027처럼 따로 고친다.
CREATE FUNCTION crm.default_sms_templates()
RETURNS TABLE (template_key text, body text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} {메뉴} 예약 안내드립니다.'),
    ('post_session', E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.'),
    ('post_amount', '[{매장 이름}] {고객 이름}님, 오늘 {오늘 차감 금액} 차감 후 잔액 {지갑 잔액}입니다.'),
    ('post_general', '[{매장 이름}] {고객 이름}님, 오늘 방문해 주셔서 감사합니다.')
$$;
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
