// 로그아웃(ST-M2-34, M2-R10, U-2-R3): 이 브라우저만 끊거나, 그 매장의 웹·앱 세션을 모두 끊는다(D-134·D-140). 자리는 웹 설정(미-M2-11 닫힘).
// 서버 POST /api/auth/logout(packages/contracts/auth.openapi.yaml). 이미 끊긴 세션(cookie_only)도 성공이라 다시 눌러도 안전하다.
// ASSUMPTION: 정본에 버튼·확인 창·실패 문구가 없어 아래 문구를 쓴다. 설정 목록의 "로그아웃" 항목 이름도 같다.
import { ActionButton, AlertDialog } from '@seed-design/react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { http } from '@/lib/http';

export function LogoutPage() {
  const navigate = useNavigate();
  const [pending, setPending] = useState<'current' | 'all' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState(false);

  async function logout(scope: 'current' | 'all') {
    setPending(scope);
    setFailed(false);
    try {
      await http.send('POST', '/api/auth/logout', { body: { scope }, envelope: true });
      void navigate('/login', { replace: true });
    } catch {
      // 403(출처)·503·연결 끊김: 화면을 그대로 두고 다시 누르게 한다.
      setFailed(true);
      setConfirming(false);
      setPending(null);
    }
  }

  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">‹ 설정</Link>
      <h1 className="text-xl font-semibold text-ink">로그아웃</h1>
      {failed && <p role="alert" className="text-sm text-critical-text">로그아웃하지 못했어요. 다시 시도해 주세요.</p>}
      <div className="flex flex-col gap-2">
        <ActionButton variant="neutralWeak" size="large" loading={pending === 'current'} disabled={pending !== null} onClick={() => void logout('current')}>
          로그아웃
        </ActionButton>
        <p className="text-sm text-ink-soft">이 브라우저에서만 로그아웃해요.</p>
      </div>
      <div className="flex flex-col gap-2">
        <ActionButton variant="criticalSolid" size="large" disabled={pending !== null} onClick={() => setConfirming(true)}>
          모든 기기 로그아웃
        </ActionButton>
        <p className="text-sm text-ink-soft">폰을 잃어버렸을 때 써요. 이 매장에 로그인된 웹과 폰 앱이 모두 바로 끊겨요.</p>
      </div>

      <AlertDialog.Root open={confirming} onOpenChange={(open) => pending === null && setConfirming(open)}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <ConfirmTitle disabled={pending !== null}>모든 기기에서 로그아웃할까요?</ConfirmTitle>
              <AlertDialog.Description>
                이 브라우저를 포함해 이 매장에 로그인된 웹과 폰 앱이 모두 바로 로그아웃돼요. 폰 앱도 다시 로그인해야 해요.
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild>
                <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={pending !== null}>그만두기</ActionButton>
              </AlertDialog.Action>
              <ActionButton variant="criticalSolid" size="large" flexGrow={1} loading={pending === 'all'} onClick={() => void logout('all')}>
                모두 로그아웃
              </ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>
    </div>
  );
}
