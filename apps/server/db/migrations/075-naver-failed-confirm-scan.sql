-- "네이버 반영 실패" 후속 조치 카드(D-178). 실행기가 매장 범위 없이 훑어 실패·막힌 요청 확정 작업이 있는 매장을 찾는다.
-- 060의 system_due_scan은 대기·실행 중만 보여 끝난 작업을 찾지 못한다. 요청 확정의 실패·막힘만 더 보여 준다.
-- 카드 만들기와 보류 문자 옮기기는 매장 범위(bv_app)에서 한다.
CREATE POLICY system_failed_confirm_scan ON crm.naver_job FOR SELECT TO bv_system
  USING (kind = 'confirm_request' AND status IN ('failed', 'blocked'));
