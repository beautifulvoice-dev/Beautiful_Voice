-- 횟수권 지우기(rev.3.1 §4.3.2, ST-M6-28): 앱 역할이 횟수권을 숨길 수 있게 is_active 고치기를 연다(017은 is_primary만 열었다).
-- 숨김만 연다. 행 삭제는 열지 않는다 — 지움 표시한 거래가 이 횟수권을 가리키고, 이력은 남아야 한다.
-- 055는 고객 검색 브랜치(feat/customer-search)가 쓰고 있어 056을 쓴다. 실행기는 이름 순으로 아직 안 돌린 파일만 돌린다.
GRANT UPDATE (is_active) ON crm.customer_pass TO bv_app;
