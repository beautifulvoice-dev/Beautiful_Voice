-- 정본 D-173: 매장 설정 "예약장 옮기는 중". 켠 시각만 둔다 — 켠 지 7일이 지나면 꺼진 것으로 본다(읽는 쪽이 판정, 끄는 작업 없음).
-- 켜진 동안 웹·앱 손 입력 "예약 추가"의 확정 문자 스위치가 꺼진 채 열린다. 사전 안내 문자는 그대로다.
-- 원장이 설정 API(settings/appointment-rules)로 켜고 끈다. NULL이면 꺼짐.
ALTER TABLE crm.shop ADD COLUMN ledger_move_started_at timestamptz;
GRANT UPDATE (ledger_move_started_at) ON crm.shop TO bv_app;
