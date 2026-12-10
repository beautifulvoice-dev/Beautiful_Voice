// 홈 "최근 등록한 예약 N건" 띠와 /home/recent 되돌리기 화면(D-118·M13-R2·ST-M13-5, 설계 24 D1-A).
// 카드 수락으로 등록된 예약을 24시간 안에 [되돌리기] → 확인 창 → 서버가 판정·문자 정리. 웹은 기한 지난 줄의 버튼만 숨긴다.
import { ActionButton, AlertDialog } from '@seed-design/react';
import { ChevronLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { shortDate } from '@/features/calendar/bookingText';
import { shopDate, shopTime } from '@/features/calendar/model';
import { REVERT_REJECT_TEXT, REVERT_WARNING_TEXT, useRevertApi, type RevertApi, type RevertibleBooking } from '@/features/calendar/revert';
import { randomKey } from '@/features/settings/useSaveAction';
import { useLoad } from '@/lib/useLoad';
import { useAutoRefresh } from './UnreadContacts';

const when = (iso: string) => `${shortDate(shopDate(Date.parse(iso)))} ${shopTime(iso)}`;
/** "오늘 15:10까지" · "내일 10:12까지" (기한은 등록 뒤 24시간이라 그 밖은 날짜로). */
function until(iso: string, now: number): string {
  const day = shopDate(Date.parse(iso));
  const label = day === shopDate(now) ? '오늘' : day === shopDate(now + 86_400_000) ? '내일' : shortDate(day);
  return `${label} ${shopTime(iso)}까지`;
}
const label = (b: RevertibleBooking) => `${when(b.startAt)} ${b.customerName} 님`;

/** 홈 맨 위 띠. 미연결·0건이면 없다. 실패하면 마지막 건수를 두고 [다시 시도](읽지 못한 연락 띠와 같다).
 * refresh가 바뀌면(예약 카드 수락 성공) 바로 다시 읽는다(설계 24 §8-1). */
export function RecentBookingsBanner({ api: supplied, refresh = 0 }: { api?: RevertApi | null; refresh?: number }) {
  const api = useRevertApi(supplied);
  return api ? <Banner api={api} refresh={refresh} /> : null;
}

function Banner({ api, refresh }: { api: RevertApi; refresh: number }) {
  const { state, reload, isLoading } = useLoad(useCallback(() => api.listRevertible(), [api]), true);
  useAutoRefresh(reload, isLoading);
  useEffect(() => { if (refresh > 0) reload(); }, [refresh, reload]);
  const retry = <ActionButton variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton>;
  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return <p role="status" className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-line px-4 py-2 text-sm">최근 등록한 예약을 불러오지 못했어요. {retry}</p>;
  }
  const count = state.data.items.length;
  if (count === 0 && !state.refreshFailed) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-neutral-weak px-4 py-2 text-sm">
      <Link to="/home/recent" className="min-h-11 content-center font-semibold">
        최근 등록한 예약 <span className="tabular-nums text-brand-text">{count}{state.data.nextCursor ? '+' : ''}건</span> · 보기
      </Link>
      {state.refreshFailed && <span role="status" className="flex items-center gap-1 text-ink-soft">최신 건수를 불러오지 못했어요. {retry}</span>}
    </div>
  );
}

type Notice = { text: string; alert?: boolean; login?: true };

export function RecentBookingsPage({ api: supplied }: { api?: RevertApi | null }) {
  const api = useRevertApi(supplied);
  if (!api) return <EmptyState title="아직 준비 중인 화면이에요" />;
  return <RecentScreen api={api} />;
}

function RecentScreen({ api }: { api: RevertApi }) {
  const pages = useRef(1);
  const load = useCallback(async () => {
    let page = await api.listRevertible();
    for (let i = 1; i < pages.current && page.nextCursor; i += 1) {
      const next = await api.listRevertible(page.nextCursor);
      page = { items: [...page.items, ...next.items], nextCursor: next.nextCursor };
    }
    return page;
  }, [api]);
  const { state, reload, isLoading } = useLoad(load, true);
  useAutoRefresh(reload, isLoading);
  const [confirming, setConfirming] = useState<RevertibleBooking>();
  const [busy, setBusy] = useState(false);
  const [notice, notify] = useState<Notice>();
  /** 결과를 모를 때(UNKNOWN) 확인 창 안에 두는 안내 — 창을 닫지 않고 같은 키로 다시 누르게 한다. */
  const [dialogError, setDialogError] = useState<string>();
  // 예약·버전마다 키 하나 — 결과를 모르면(UNKNOWN) 다시 눌러도 같은 키라 한 번만 처리된다. 결과가 확정되면 버린다.
  const keys = useRef(new Map<string, string>());
  const now = Date.now();

  const open = (booking: RevertibleBooking) => { notify(undefined); setDialogError(undefined); setConfirming(booking); };

  async function revert(booking: RevertibleBooking) {
    if (busy) return;
    const slot = `${booking.id}:${booking.version}`;
    const key = keys.current.get(slot) ?? randomKey();
    keys.current.set(slot, key);
    setBusy(true);
    setDialogError(undefined);
    try {
      const result = await api.revert(booking.id, booking.version, key);
      // 결과를 모르면 창을 연 채로 둔다(지갑 창과 같다). 결과가 확정됐을 때만 닫는다.
      if (!result.ok && result.reason === 'UNKNOWN') {
        setDialogError(REVERT_REJECT_TEXT.UNKNOWN);
        return;
      }
      keys.current.delete(slot);
      setConfirming(undefined);
      if (result.ok) {
        const lines = result.warnings.map((w) => REVERT_WARNING_TEXT[w.code]).filter((t) => t !== undefined);
        notify({ text: [`${label(booking)} 예약을 되돌렸어요.`, ...lines].join(' ') });
      } else {
        notify({ alert: true, text: REVERT_REJECT_TEXT[result.reason], login: result.reason === 'UNAUTHENTICATED' || undefined });
      }
      reload();
    } finally {
      setBusy(false);
    }
  }

  const items = state.status === 'ok' ? state.data.items : [];
  return (
    <div className="px-4 py-6 md:px-6">
      <Link to="/home" className="mb-3 flex min-h-11 items-center gap-1 text-sm font-semibold text-brand-text"><ChevronLeft aria-hidden size={18} /> 홈으로</Link>
      {notice && (
        <p role={notice.alert ? 'alert' : 'status'} className="mb-3 rounded-xl border border-line px-4 py-3 text-sm">
          {notice.text}
          {notice.login && <Link to="/login" className="ml-2 font-semibold text-brand-text underline">다시 로그인</Link>}
        </p>
      )}
      <section aria-labelledby="recent-heading" className="overflow-hidden rounded-xl border border-line">
        <h1 id="recent-heading" className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">최근 등록한 예약</h1>
        <p className="border-b border-line px-4 py-2 text-sm text-ink-soft">카드를 수락해 등록한 예약은 24시간 안에 되돌릴 수 있어요. 그 뒤에는 캘린더에서 직접 고쳐 주세요.</p>
        {state.status === 'loading' && <p role="status" className="p-4 text-sm">불러오는 중이에요.</p>}
        {state.status === 'error' && <ErrorState onRetry={reload} />}
        {state.status === 'ok' && state.refreshFailed && (
          <p role="status" className="flex items-center justify-between border-b border-line px-4 py-2 text-sm">최신 목록을 불러오지 못했어요.
            <ActionButton variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton></p>
        )}
        {state.status === 'ok' && (items.length === 0 ? <EmptyState title="되돌릴 수 있는 예약이 없어요" /> : (
          <ul aria-label="되돌릴 수 있는 예약" className="divide-y divide-line">
            {items.map((b) => (
              <li key={b.id} className="flex min-h-16 flex-wrap items-center justify-between gap-2 px-4 py-3">
                <span className="text-sm">
                  <strong className="tabular-nums">{when(b.startAt)}</strong> · {b.customerName} · {b.menuName ?? '메뉴 비어 있음'}
                  {' '}<span className="whitespace-nowrap text-ink-soft">· {until(b.revertibleUntil, now)}</span>
                </span>
                {/* 기한이 지난 줄은 버튼을 숨기고 다음 조회 때 빠진다. 판정은 서버가 한다. */}
                {Date.parse(b.revertibleUntil) > now && (
                  <ActionButton variant="neutralWeak" size="medium" aria-label={`${label(b)} 예약 되돌리기`} onClick={() => open(b)}>되돌리기</ActionButton>
                )}
              </li>
            ))}
          </ul>
        ))}
        {state.status === 'ok' && state.data.nextCursor && (
          <div className="border-t border-line p-3">
            <ActionButton variant="neutralWeak" size="medium" className="w-full" onClick={() => { pages.current += 1; reload(); }}>더 보기</ActionButton>
          </div>
        )}
      </section>
      <AlertDialog.Root open={!!confirming} onOpenChange={(open) => { if (!open && !busy) setConfirming(undefined); }}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <ConfirmTitle disabled={busy}>{confirming && `${label(confirming)} 예약을 되돌릴까요?`}</ConfirmTitle>
              <AlertDialog.Description>
                캘린더에서 빠지고, 보내기 전인 안내 문자는 취소돼요. 안내 문자(확정·사전 안내)를 이미 받았으면 취소 문자를 보낼지 따로 물어볼게요.
              </AlertDialog.Description>
              {dialogError && <p role="alert" className="text-sm text-critical-text">{dialogError}</p>}
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild>
                <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={busy}>닫기</ActionButton>
              </AlertDialog.Action>
              <ActionButton variant="brandSolid" size="large" flexGrow={1} loading={busy} disabled={busy} onClick={() => { if (confirming) void revert(confirming); }}>되돌리기</ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>
    </div>
  );
}
