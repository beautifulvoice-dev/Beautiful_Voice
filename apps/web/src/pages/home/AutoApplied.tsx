import { ActionButton, AlertDialog, Badge } from '@seed-design/react';
import { ChevronLeft } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { AutoAppliedItem } from '@bv/contracts';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { shortDate } from '@/features/calendar/bookingText';
import { shopDate, shopTime } from '@/features/calendar/model';
import { autoAppliedApi, autoAppliedUndoError } from '@/features/cards/autoAppliedApi';
import { randomKey } from '@/features/settings/useSaveAction';
import { useLoad } from '@/lib/useLoad';
import { useAutoRefresh } from './UnreadContacts';

const when = (iso: string) => `${shortDate(shopDate(Date.parse(iso)))} ${shopTime(iso)}`;
const canUndo = (item: AutoAppliedItem) => item.kind === 'naver_confirmed' &&
  !!item.undoId && !!item.revertibleUntil && Date.parse(item.revertibleUntil) > Date.now();

export function AutoAppliedPage({ api = autoAppliedApi }: { api?: typeof autoAppliedApi }) {
  const pages = useRef(1);
  const load = useCallback(async () => {
    let page = await api.list();
    for (let i = 1; i < pages.current && page.nextCursor; i += 1) {
      const next = await api.list(page.nextCursor);
      page = { items: [...page.items, ...next.items], nextCursor: next.nextCursor };
    }
    return page;
  }, [api]);
  const { state, reload, isLoading } = useLoad(load, true);
  useAutoRefresh(reload, isLoading);
  const [confirming, setConfirming] = useState<AutoAppliedItem>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [dialogError, setDialogError] = useState<string>();
  const pending = useRef(false);
  const keys = useRef(new Map<string, string>());

  function open(item: AutoAppliedItem) {
    setDialogError(undefined);
    setNotice(undefined);
    setConfirming(item);
  }

  async function undo(item: AutoAppliedItem) {
    const { undoId } = item;
    if (!undoId || pending.current) return;
    const existingKey = keys.current.get(undoId);
    if (!existingKey && !canUndo(item)) {
      setNotice({ error: true, text: '24시간이 지나 되돌릴 수 없어요.' });
      setConfirming(undefined);
      reload();
      return;
    }
    const key = existingKey ?? randomKey();
    keys.current.set(undoId, key);
    pending.current = true;
    setBusy(true);
    setDialogError(undefined);
    try {
      const result = await api.undo(undoId, key);
      setNotice({ text: result.naverStillBooked
        ? '캘린더에서만 지웠어요. 네이버 예약은 네이버에서 직접 취소해 주세요.'
        : '캘린더 예약을 되돌렸어요.' });
    } catch (error) {
      const { text, retrySameKey } = autoAppliedUndoError(error);
      if (retrySameKey) {
        setDialogError(text);
        return;
      }
      setNotice({ text, error: true });
    } finally {
      pending.current = false;
      setBusy(false);
    }
    keys.current.delete(undoId);
    setConfirming(undefined);
    reload();
  }

  return (
    <div className="px-4 py-6 md:px-6">
      <Link to="/home" className="mb-3 flex min-h-11 items-center gap-1 text-sm font-semibold text-brand-text"><ChevronLeft aria-hidden size={18} /> 홈으로</Link>
      {notice && <p role={notice.error ? 'alert' : 'status'} className="mb-3 rounded-xl border border-line px-4 py-3 text-sm">{notice.text}</p>}
      <section aria-labelledby="auto-applied-title" className="overflow-hidden rounded-xl border border-line">
        <h1 id="auto-applied-title" className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">최근 자동 반영</h1>
        <p className="border-b border-line px-4 py-2 text-sm text-ink-soft">최근 7일간 자동으로 반영한 네이버 예약과 취소 내역이에요.</p>
        {state.status === 'loading' && <p role="status" className="p-4 text-sm">불러오는 중이에요.</p>}
        {state.status === 'error' && <ErrorState onRetry={reload} />}
        {state.status === 'ok' && state.refreshFailed && <ErrorState onRetry={reload} />}
        {state.status === 'ok' && (state.data.items.length === 0
          ? <EmptyState title="자동으로 반영한 예약이 없어요" />
          : <ul aria-label="자동 반영 내역" className="divide-y divide-line">
            {state.data.items.map((item) => (
              <li key={`${item.appointmentId}:${item.kind}:${item.appliedAt}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div className="space-y-1 text-sm">
                  <Badge.Root tone={item.kind === 'naver_confirmed' ? 'brand' : 'neutral'} variant="weak" size="medium">
                    <Badge.Label>{item.kind === 'naver_confirmed' ? '예약 확정' : '취소 반영'}</Badge.Label>
                  </Badge.Root>
                  <p><strong>{item.customerName ?? '이름 미확인'}</strong> · {when(item.startAt)} · {item.menuName ?? '메뉴 없음'}</p>
                  <p className="text-ink-soft">{when(item.appliedAt)} 반영{!item.customerLinked && ' · 고객 확인 필요'}</p>
                  {!item.customerLinked && item.customerLinkCardId && <Link
                    to={`/home?card=${encodeURIComponent(item.customerLinkCardId)}`}
                    className="inline-flex min-h-11 items-center font-semibold text-brand-text underline">누구인지 정하기</Link>}
                </div>
                {canUndo(item) && <ActionButton variant="neutralWeak" size="medium" aria-label={`${item.customerName ?? '이름 미확인'} 예약 되돌리기`} onClick={() => open(item)}>되돌리기</ActionButton>}
              </li>
            ))}
          </ul>)}
        {state.status === 'ok' && state.data.nextCursor && <div className="border-t border-line p-3">
          <ActionButton variant="neutralWeak" size="medium" className="w-full" onClick={() => { if (!isLoading()) { pages.current += 1; reload(); } }}>더 보기</ActionButton>
        </div>}
      </section>
      <AlertDialog.Root open={!!confirming} onOpenChange={(open) => { if (!open && !pending.current) setConfirming(undefined); }}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <ConfirmTitle disabled={busy}>{confirming?.customerName ?? '이름 미확인'} 예약을 되돌릴까요?</ConfirmTitle>
              <AlertDialog.Description>캘린더 예약만 지워요. 네이버 예약은 네이버에서 직접 취소해 주세요.</AlertDialog.Description>
              {dialogError && <p role="alert" className="text-sm text-critical-text">{dialogError}</p>}
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild><ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={busy}>닫기</ActionButton></AlertDialog.Action>
              <ActionButton variant="brandSolid" size="large" flexGrow={1} loading={busy} disabled={busy}
                onClick={() => { if (confirming) void undo(confirming); }}>되돌리기</ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>
    </div>
  );
}
