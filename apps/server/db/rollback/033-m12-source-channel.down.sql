-- 033(M12-F3 출처 10종) 되돌리기. 033을 적용한 뒤 새 API가 뜨지 않아 옛 API로 돌아가야 할 때만 손으로 실행한다.
-- 순서·실행 명령: deploy/README.md "4. 쓰기를 멈추고 하는 마이그레이션". 마이그레이션 계정으로, 한 트랜잭션 안에서 실행한다.
-- migrate.cjs는 migrations/ 폴더만 읽으므로 이 파일은 자동으로 실행되지 않는다.
-- 033 뒤에 새 API가 쓴 값도 옛 값으로 되돌린다: 웹·앱 손 입력 → manual, voice → voice_task, csv → csv_import.
-- 되돌리면 잃는 것: 웹/앱 손 입력 구분, 기록의 migrated(033이 web_manual로 합쳤다). 예약 출처 칸은 지운다.
-- 매핑 CASE에 ELSE가 없다: 옛 코드가 받지 못하는 값(sms·naver 등)이 있으면 통째로 실패한다(조용히 잘못 옮기지 않는다).
-- ALTER COLUMN TYPE … USING은 DDL이라 행 트리거·RLS를 거치지 않는다 → version·updated_at·이력은 그대로다.

-- 1. 고객(007·016): 기본값 없음, CHECK 4값.
ALTER TABLE crm.customer ALTER COLUMN created_source TYPE text USING (CASE created_source
  WHEN 'web_manual' THEN 'manual' WHEN 'app_manual' THEN 'manual' WHEN 'voice' THEN 'voice_task'
  WHEN 'onboarding' THEN 'onboarding' WHEN 'csv' THEN 'csv_import' END);
ALTER TABLE crm.customer ADD CONSTRAINT customer_created_source_check
  CHECK (created_source IN ('manual', 'voice_task', 'onboarding', 'csv_import'));

-- 2. 기록(016): 기본값 manual, CHECK 4값.
ALTER TABLE crm.customer_notes ALTER COLUMN created_source TYPE text USING (CASE created_source
  WHEN 'web_manual' THEN 'manual' WHEN 'app_manual' THEN 'manual' WHEN 'voice' THEN 'voice_task'
  WHEN 'csv' THEN 'csv_import' END);
ALTER TABLE crm.customer_notes ALTER COLUMN created_source SET DEFAULT 'manual';
ALTER TABLE crm.customer_notes ADD CONSTRAINT customer_notes_created_source_check
  CHECK (created_source IN ('manual', 'voice_task', 'csv_import', 'migrated'));

-- 3. 차단(014): 기본값 manual, CHECK 2값, bv_app은 출처를 쓰지 못한다.
REVOKE INSERT (created_source) ON crm.calendar_block FROM bv_app;
ALTER TABLE crm.calendar_block ALTER COLUMN created_source TYPE text USING (CASE created_source
  WHEN 'web_manual' THEN 'manual' WHEN 'app_manual' THEN 'manual' WHEN 'voice' THEN 'voice_task' END);
ALTER TABLE crm.calendar_block ALTER COLUMN created_source SET DEFAULT 'manual';
ALTER TABLE crm.calendar_block ADD CONSTRAINT calendar_block_created_source_check
  CHECK (created_source IN ('manual', 'voice_task'));

-- 4. 예약(008): 033이 만든 칸을 지운다(칸 권한도 함께 사라진다).
ALTER TABLE crm.appointment_m1 DROP COLUMN created_source;

-- 5. 다음 migrate.cjs가 033을 다시 적용하도록 기록을 지운다.
DELETE FROM crm.schema_migration WHERE name = '033-m12-source-channel.sql';
