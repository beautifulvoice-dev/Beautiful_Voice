-- 앱 연결 코드 교환(POST /api/auth/app-sessions, #298)은 API 서버가 한다. API 서버는 bv_app 연결만 갖는다
-- (bv_provision은 운영자 매장 열기 명령줄 전용). 그래서 057의 정의자 함수를 bv_app에도 연다 — 초대 코드(032 redeem_owner_invite)와 같은 방식.
-- 함수는 해시가 맞고 기한 안인 원장 자리 한 줄만 비우고 돌려준다. bv_app이 해시 칸을 읽는 권한은 여전히 없다.
-- bv_app은 코드를 쓰고 같은 트랜잭션에서 그 매장의 앱 세션·기기 줄을 만든다(뒤가 실패하면 코드도 되살아난다).
GRANT EXECUTE ON FUNCTION crm.redeem_app_pairing_code(bytea) TO bv_app;
