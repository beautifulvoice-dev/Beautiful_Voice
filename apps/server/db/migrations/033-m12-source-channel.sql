-- M12-F3 출처 열 값(M12-R8·R9, D-54): 예약·고객·기록·차단의 출처가 같은 도메인 crm.source_channel(030)을 쓴다.
-- 출처는 만들 때 한 번 정하고 바꾸지 않는다. bv_app에 UPDATE 권한을 주지 않는다.
-- 기본값이 없다: 새 행은 쓰는 쪽(서버 도메인 함수)이 출처를 꼭 적는다. 빠뜨리면 NOT NULL로 바로 실패한다.
-- 매핑 CASE에 ELSE가 없다: 모르는 옛 값이 있으면 NULL → NOT NULL 위반으로 마이그레이션 전체가 실패한다(조용히 잘못 옮기지 않는다).
-- ALTER COLUMN TYPE … USING과 ADD COLUMN … DEFAULT는 표를 통째로 다시 쓰는 DDL이라
--   행 트리거(version 올림·이력)를 부르지 않고 RLS(FORCE 포함)도 거치지 않는다 → 모든 매장의 행이 함께 옮겨지고
--   version·updated_at·appointment_m1_event는 그대로다.
-- 028·029·031·032는 다른 PR이 쓰고 있어 033을 쓴다. 006 옛 예약 표(crm.appointment)는 건드리지 않는다.

-- 1. 고객(007·016). 기본값은 처음부터 없다.
ALTER TABLE crm.customer DROP CONSTRAINT customer_created_source_check;
ALTER TABLE crm.customer ALTER COLUMN created_source TYPE crm.source_channel USING (CASE created_source
  WHEN 'manual' THEN 'web_manual' WHEN 'voice_task' THEN 'voice'
  WHEN 'onboarding' THEN 'onboarding' WHEN 'csv_import' THEN 'csv' END)::crm.source_channel;

-- 2. 기록(016). migrated = M1 특이사항에서 옮긴 기록 → 원장이 웹에서 쓴 글이라 웹 손 입력.
ALTER TABLE crm.customer_notes DROP CONSTRAINT customer_notes_created_source_check;
ALTER TABLE crm.customer_notes ALTER COLUMN created_source DROP DEFAULT;
ALTER TABLE crm.customer_notes ALTER COLUMN created_source TYPE crm.source_channel USING (CASE created_source
  WHEN 'manual' THEN 'web_manual' WHEN 'voice_task' THEN 'voice'
  WHEN 'csv_import' THEN 'csv' WHEN 'migrated' THEN 'web_manual' END)::crm.source_channel;

-- 3. 차단(014). 지금까지는 bv_app이 출처를 못 써서 DB 기본값 manual만 들어갔다.
ALTER TABLE crm.calendar_block DROP CONSTRAINT calendar_block_created_source_check;
ALTER TABLE crm.calendar_block ALTER COLUMN created_source DROP DEFAULT;
ALTER TABLE crm.calendar_block ALTER COLUMN created_source TYPE crm.source_channel USING (CASE created_source
  WHEN 'manual' THEN 'web_manual' WHEN 'voice_task' THEN 'voice' END)::crm.source_channel;
GRANT INSERT (created_source) ON crm.calendar_block TO bv_app;

-- 4. 예약(008): 칸을 새로 만든다. 지금 있는 예약은 모두 웹 손 입력(M12-R9). 채운 뒤 기본값을 지운다.
ALTER TABLE crm.appointment_m1 ADD COLUMN created_source crm.source_channel NOT NULL DEFAULT 'web_manual';
ALTER TABLE crm.appointment_m1 ALTER COLUMN created_source DROP DEFAULT;
GRANT INSERT (created_source) ON crm.appointment_m1 TO bv_app;
