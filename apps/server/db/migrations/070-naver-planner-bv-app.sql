-- 네이버 작업 계획기(M9 3-2·M9-R6·R7·R11, D-63·D-109): 캘린더 쓰기(예약·관리 불가 시간)와 같은 트랜잭션에서
-- 그 시간을 네이버에서 막기·옮기기·풀기 작업을 넣는다. 060은 앱 서버(bv_app)에 요청 확정 작업만 열었다 — 권한만 넓힌다(표·칸 그대로).
-- 네이버에서 온 예약을 캘린더에서 바꾸거나 취소하면 네이버에서도 바꾸거나 취소하는 작업(change_booking·cancel_booking)도 넣는다(M9-R7).

-- 1) 옮기기 작업은 원래 시간도 적는다.
GRANT INSERT (previous_slot_start_at, previous_slot_end_at) ON crm.naver_job TO bv_app;

-- 2) 넣을 수 있는 종류: 여섯 가지 전부. 늘 대기(queued)로만 넣는다.
DROP POLICY app_insert_confirm_only ON crm.naver_job;
CREATE POLICY app_insert_queued ON crm.naver_job AS RESTRICTIVE FOR INSERT TO bv_app
  WITH CHECK (status = 'queued');

-- 3) 같은 대상에 새 계획이 생기면 기다리던 작업을 대체(superseded newer_state)한다. 대상이 사라졌으면 target_gone.
DROP POLICY app_owner_moves ON crm.naver_job;
CREATE POLICY app_owner_moves ON crm.naver_job AS RESTRICTIVE FOR UPDATE TO bv_app
  USING (status IN ('queued', 'blocked', 'failed'))
  WITH CHECK (status IN ('queued', 'resolved_manually')
    OR (status = 'superseded' AND reason_code IN ('disconnected', 'newer_state', 'target_gone')));
