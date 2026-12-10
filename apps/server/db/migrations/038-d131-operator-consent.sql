-- D-131 전환기 동의: 방문 때 대면 서명을 받은 매장은 운영자 명령으로 원장 동의를 서버에 기록한다.
-- 12/09 현행 앱(v2.5.6 mini)처럼 앱에 동의 화면이 없는 동안 쓴다. 대면 서명 문서 원본은 서버 밖에 보관한다(D-08).
-- source: online = 원장이 웹·앱 화면에서 동의(기존 행 모두), operator = 운영자 명령으로 기록.
-- bv_app의 INSERT 칸에는 source를 주지 않는다. 앱 코드는 operator를 쓸 수 없고 기본값 online만 남는다.
-- 036은 열린 PR(#226), 037은 열린 PR(#224)이 써서 038을 쓴다. 머지 직전에 다시 확인한다.
ALTER TABLE crm.owner_consent
  ADD COLUMN source text NOT NULL DEFAULT 'online' CHECK (source IN ('online', 'operator'));

-- 운영 명령(bv_provision)은 매장 원장 자리에 있는 사용자의 동의만 넣고 읽는다.
CREATE POLICY provision_consent ON crm.owner_consent TO bv_provision
  USING (EXISTS (SELECT 1 FROM crm.user_membership m WHERE m.user_id = owner_consent.user_id))
  WITH CHECK (source = 'operator' AND EXISTS (SELECT 1 FROM crm.user_membership m WHERE m.user_id = owner_consent.user_id));
GRANT SELECT (user_id, version, source), INSERT (user_id, version, consent_text, source)
  ON crm.owner_consent TO bv_provision;
