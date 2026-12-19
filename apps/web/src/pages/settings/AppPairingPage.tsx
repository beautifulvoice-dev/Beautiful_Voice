// 앱 연결 코드(#297 가1, D-131·D-140): 웹에 로그인한 원장이 숫자 8자리 코드를 만들고, 폰 앱에 입력해 연결한다.
// 서버 POST /api/auth/app-pairing-codes(packages/contracts/auth.openapi.yaml): 10분, 한 번만, 새로 만들면 옛 코드는 무효.
// 코드는 화면에만 보이고 저장하지 않는다(새로고침하면 사라짐 — 다시 만들면 된다). 멱등 키를 쓰지 않는 주소라(R6 예외) 실패하면 새로 만든다.
// ASSUMPTION: 정본에 화면 문구가 없어 아래 문구를 쓴다. 자리는 설정 목록(로그아웃 위).
import { ActionButton } from '@seed-design/react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { AppPairingCode, AppPairingCodeResponse } from '@bv/contracts';
import { http } from '@/lib/http';

const clock = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit' });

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

  const leftMin = pairing && !expired ? Math.max(1, Math.ceil((Date.parse(pairing.expiresAt) - now) / 60_000)) : 0;
  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      {!standalone && <Link to="/settings" className="text-sm text-ink-soft md:hidden">‹ 설정</Link>}
      <h1 className="text-xl font-semibold text-ink">폰 앱 연결</h1>
      <p className="text-sm text-ink-soft">
        폰의 뷰티풀보이스 앱에서 [연결 코드 입력]을 누르고 아래 코드를 넣어 주세요. 코드는 10분 동안 한 번만 쓸 수 있어요.
      </p>
      {failed && <p role="alert" className="text-sm text-critical-text">코드를 만들지 못했어요. 다시 시도해 주세요.</p>}
      {pairing && !expired && (
        <section aria-label="앱 연결 코드" className="flex flex-col gap-1 rounded-lg border border-line bg-neutral-weak px-4 py-4">
          <span className="font-mono text-3xl font-bold tracking-widest text-ink" data-testid="pairing-code">{spacedCode(pairing.code)}</span>
          <span className="text-sm text-ink-soft">{clock.format(new Date(pairing.expiresAt))}까지 · {leftMin}분 남음</span>
        </section>
      )}
      {expired && <p className="text-sm text-ink-soft">코드 시간이 지났어요. 새 코드를 만들어 주세요.</p>}
      <div className="flex flex-col gap-2">
        <ActionButton variant="brandSolid" size="large" loading={pending} disabled={pending} onClick={() => void create()}>
          {pairing && !expired ? '새 코드 만들기' : '앱 연결 코드 만들기'}
        </ActionButton>
        {pairing && !expired && <p className="text-sm text-ink-soft">새로 만들면 위 코드는 더 쓸 수 없어요.</p>}
      </div>
    </div>
  );
}
