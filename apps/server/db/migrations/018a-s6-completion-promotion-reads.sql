-- S6 종료 5분 전 승격(설계 14 §6-1): 워커(bv_system)가 최초 차감안을 계산할 때 읽는 칸만 연다.
-- 행 범위는 각 표의 shop_scope(app.shop_id) 정책이 그대로 제한한다. 쓰기 권한은 주지 않는다.
GRANT SELECT (id, shop_id, default_price) ON crm.menu TO bv_system;
GRANT SELECT (id, shop_id, customer_id, menu_id, is_primary, is_active, created_at) ON crm.customer_pass TO bv_system;
GRANT SELECT (shop_id, customer_id, unit_type, pass_id, signed_delta, deleted_at) ON crm.wallet_entry TO bv_system;
