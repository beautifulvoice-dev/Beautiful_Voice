-- S03 원장 로그인 세션(정본 M2-R8·R10, D-15·D-134·D-140·D-141): 기기마다 세션 한 줄을 DB에 둔다.
-- 서명 토큰만으로는 서버가 토큰을 끊을 수 없어 "모든 기기 로그아웃"(ST-M2-34)과 쓸 때마다 만료 연장(D-134)을 못 한다.
-- 토큰은 랜덤 값이고 DB에는 SHA-256 해시만 둔다. 웹(쿠키)과 앱(Bearer)이 같은 표를 쓴다 — 모든 기기 로그아웃이 둘 다 끊는다.
-- 034·035는 열린 PR(원장 연락 번호, 카드 결과)이 쓰고 있어 036을 쓴다.

CREATE TABLE crm.owner_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES crm.shop (id),
  user_id uuid NOT NULL,
  surface text NOT NULL CHECK (surface IN ('web', 'app')),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IN ('logout', 'logout_all')),
  UNIQUE (shop_id, id),
  CONSTRAINT owner_session_revoked_with_reason CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)),
  CONSTRAINT owner_session_expires_after_created CHECK (expires_at > created_at)
);

-- 모든 기기 로그아웃·유효 세션 수(AC-MS-45)는 매장의 살아 있는 세션만 본다.
CREATE INDEX owner_session_live_by_shop ON crm.owner_session (shop_id) WHERE revoked_at IS NULL;

ALTER TABLE crm.owner_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.owner_session FORCE ROW LEVEL SECURITY;
CREATE POLICY shop_scope ON crm.owner_session
  USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
-- 요청이 들어온 시점엔 매장을 모른다. 매장이 정해지기 전에는 토큰 해시가 같은 한 줄만 보인다(004 원장 조회와 같은 방식).
CREATE POLICY token_lookup ON crm.owner_session
  FOR SELECT TO bv_app
  USING (
    nullif(current_setting('app.shop_id', true), '') IS NULL
    AND token_hash = decode(nullif(current_setting('app.session_token_hash', true), ''), 'hex')
  );

-- 로그인은 매장이 정해진 뒤 만든다. 로그아웃·연장은 칸 단위로만 고친다. 지우지 않는다(누가 언제 로그인했는지 남긴다).
GRANT SELECT, INSERT (shop_id, user_id, surface, token_hash, expires_at) ON crm.owner_session TO bv_app;
GRANT UPDATE (last_used_at, expires_at, revoked_at, revoke_reason) ON crm.owner_session TO bv_app;
