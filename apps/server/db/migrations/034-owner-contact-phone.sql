-- 원장 연락 번호 칸(정본 M6-R22, D-38·D-73). 모든 문자 끝 꼬리말("문의 010-0000-0000")에 쓰고, 비어 있으면 문자를 보내지 않는다(M7-R14).
-- 숫자만 저장한다(@bv/customers normalizePhone 결과: 휴대폰·유선 9~11자리). 표시할 때 하이픈을 넣는다.
-- 기존 매장은 NULL로 시작한다 → 이 칸을 채우기 전까지 그 매장 문자는 나가지 않는다(배포 절차에서 채운다).
ALTER TABLE crm.shop_settings ADD COLUMN owner_contact_phone text
  CONSTRAINT shop_settings_owner_contact_phone_digits CHECK (owner_contact_phone IS NULL OR owner_contact_phone ~ '^0[0-9]{8,10}$');

-- 원장 웹 설정(매장 정보)에서 고친다. 에이전트(bv_ai_executor)에는 쓰기 권한을 주지 않는다(M6-R24).
GRANT UPDATE (owner_contact_phone) ON crm.shop_settings TO bv_app;
-- 매장 열기 명령이 함께 채운다(M1-R2, 권장). 같은 트랜잭션에서 app.shop_id를 새 매장으로 두므로 shop_scope 정책을 그대로 지난다.
GRANT SELECT (shop_id), UPDATE (owner_contact_phone) ON crm.shop_settings TO bv_provision;
-- 문자 워커가 발송 직전에 다시 확인한다(S5-R9).
GRANT SELECT (owner_contact_phone) ON crm.shop_settings TO bv_system;
