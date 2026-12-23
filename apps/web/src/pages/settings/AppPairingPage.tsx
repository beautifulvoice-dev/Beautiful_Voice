// 앱 연결 코드(#297 가1, D-131·D-140): 웹에 로그인한 원장이 숫자 8자리 코드를 만들고, 폰 앱에 입력해 연결한다.
// 서버 POST /api/auth/app-pairing-codes(packages/contracts/auth.openapi.yaml): 10분, 한 번만, 새로 만들면 옛 코드는 무효.
// 코드는 화면에만 보이고 저장하지 않는다(새로고침하면 사라짐 — 다시 만들면 된다). 멱등 키를 쓰지 않는 주소라(R6 예외) 실패하면 새로 만든다.
// 연결된 폰(GET /api/auth/app-devices)을 주기로 다시 읽어, 코드를 쓴 순간 코드를 지우고 "연결됐어요"로 바꾼다. 자료가 들어오는지도 함께 보인다.
// ASSUMPTION: 정본에 화면 문구가 없어 아래 문구를 쓴다. 자리는 설정 목록(로그아웃 위).
import { ActionButton } from '@seed-design/react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { AppDevice, AppDeviceListResponse, AppPairingCode, AppPairingCodeResponse } from '@bv/contracts';
import { http } from '@/lib/http';
import { useLoad } from '@/lib/useLoad';
import { useAutoRefresh } from '../home/UnreadContacts';

const clock = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit' });

const dateTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CODE_MS = 10 * 60_000;
/** 코드를 띄워 두고 기다리는 동안은 자주 본다. */
const WAITING_MS = 3_000;

async function loadDevices(): Promise<AppDevice[]> {
  const response = await http.get<AppDeviceListResponse>('/api/auth/app-devices');
  if (!Array.isArray(response.data?.appDevices)) throw new Error('응답에 appDevices가 없다');
  return response.data.appDevices;
}

/** 1234 5678처럼 네 자리씩 띄워 읽기 쉽게 한다(입력은 숫자만). */
export function spacedCode(code: string): string {
  return code.replace(/^(\d{4})(\d{4})$/, '$1 $2');
}

/** standalone: 동의 전 화면(RequireSession)에서 셸 없이 열 때. 설정으로 가는 링크를 숨긴다(누르면 다시 동의 화면이라 헷갈린다). */
export function AppPairingPage({ standalone = false }: { standalone?: boolean } = {}) {
  const [pairing, setPairing] = useState<AppPairingCode | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // 남은 시간을 보여 주고, 지나면 코드를 지운다(서버도 10분 뒤 거절한다).
  useEffect(() => {
    if (!pairing) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairing]);
  const expired = pairing !== null && Date.parse(pairing.expiresAt) <= now;

  const { state, reload, isLoading } = useLoad(useCallback(loadDevices, []), true);
  const devices = state.status === 'ok' ? state.data : [];
  // 코드를 만든 때(서버 시계)보다 뒤에 연결한 폰이 있으면 이 코드를 쓴 것이다. 전부터 연결돼 있던 폰은 세지 않는다.
  const connected = pairing !== null && devices.some((d) => Date.parse(d.connectedAt) >= Date.parse(pairing.expiresAt) - CODE_MS);
  const waiting = pairing !== null && !expired && !connected;
  useAutoRefresh(reload, isLoading, waiting ? WAITING_MS : undefined);

  async function create() {
    setPending(true);
    setFailed(false);
    try {
      const response = await http.send<AppPairingCodeResponse>('POST', '/api/auth/app-pairing-codes');
      setPairing(response.data.appPairingCode);
      setNow(Date.now());
    } catch {
      // 403(출처)·401(다시 로그인)·503·연결 끊김: 코드를 지우고 다시 누르게 한다.
      setPairing(null);
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  const leftMin = waiting ? Math.max(1, Math.ceil((Date.parse(pairing.expiresAt) - now) / 60_000)) : 0;
  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      {!standalone && <Link to="/settings" className="text-sm text-ink-soft md:hidden">‹ 설정</Link>}
      <h1 className="text-xl font-semibold text-ink">폰 앱 연결</h1>
      <p className="text-sm text-ink-soft">
        폰의 뷰티풀보이스 앱에서 [연결 코드 입력]을 누르고 아래 코드를 넣어 주세요. 코드는 10분 동안 한 번만 쓸 수 있어요.
      </p>
      {failed && <p role="alert" className="text-sm text-critical-text">코드를 만들지 못했어요. 다시 시도해 주세요.</p>}
      {connected && <p role="status" className="rounded-lg border border-line bg-neutral-weak px-4 py-4 font-semibold text-ink">폰이 연결됐어요.</p>}
      {waiting && (
        <section aria-label="앱 연결 코드" className="flex flex-col gap-1 rounded-lg border border-line bg-neutral-weak px-4 py-4">
          <span className="font-mono text-3xl font-bold tracking-widest text-ink" data-testid="pairing-code">{spacedCode(pairing.code)}</span>
          <span className="text-sm text-ink-soft">{clock.format(new Date(pairing.expiresAt))}까지 · {leftMin}분 남음</span>
        </section>
      )}
      {expired && !connected && <p className="text-sm text-ink-soft">코드 시간이 지났어요. 새 코드를 만들어 주세요.</p>}
      <div className="flex flex-col gap-2">
        <ActionButton variant="brandSolid" size="large" loading={pending} disabled={pending} onClick={() => void create()}>
          {waiting ? '새 코드 만들기' : '앱 연결 코드 만들기'}
        </ActionButton>
        {waiting && <p className="text-sm text-ink-soft">새로 만들면 위 코드는 더 쓸 수 없어요.</p>}
      </div>
      <section aria-label="연결된 폰" className="flex flex-col gap-2">
        <h2 className="text-base font-semibold text-ink">연결된 폰</h2>
        {state.status === 'loading' && <p className="text-sm text-ink-soft">확인하고 있어요.</p>}
        {(state.status === 'error' || (state.status === 'ok' && state.refreshFailed)) && (
          <p role="status" className="flex items-center justify-between gap-2 text-sm text-ink-soft">
            연결 상태를 확인하지 못했어요.
            <ActionButton variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton>
          </p>
        )}
        {state.status === 'ok' && devices.length === 0 && <p className="text-sm text-ink-soft">아직 연결된 폰이 없어요.</p>}
        {devices.length > 0 && (
          <ul className="flex flex-col gap-2">
            {devices.map((device) => (
              <li key={device.id} className="flex flex-col gap-1 rounded-lg border border-line px-4 py-3 text-sm text-ink-soft">
                <span className="font-semibold text-ink">폰 앱 {device.appVersion}</span>
                <span>연결한 때 {dateTime.format(new Date(device.connectedAt))}</span>
                <span>마지막 신호 {dateTime.format(new Date(device.lastSeenAt))}</span>
                <span>{device.lastContactReceivedAt
                  ? `마지막으로 받은 연락 ${dateTime.format(new Date(device.lastContactReceivedAt))}`
                  : '연결한 뒤 받은 연락이 아직 없어요.'}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
