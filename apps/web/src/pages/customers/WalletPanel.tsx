// 고객 상세의 지갑(F3 · S4, rev.3.1 §4.3 D-4, 설계 13 D5): 요약만 먼저 — 횟수권(대표 먼저)과 선불금 잔액 카드.
// 카드를 누르면 바로 아래에 그 항목의 거래 내역이 펼쳐진다(최신순, 더 보기). 음수는 실패가 아니라 빨간 경고로 보인다(§4.3-4).
// [+ 내역 추가](결제·차감)·[+ 횟수권](구매·발급)으로 쓰고, 저장하면 요약과 그 항목 내역을 다시 읽는다(설계 13 §3).
// 거래 고치기·지우기는 없다(설계 13 D2). 완료 카드 차감만 24시간 안에 [차감취소]로 반대 거래를 건다(설계 18).
import { Badge } from '@seed-design/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatNoteTime } from '@/features/customers/model';
import { useWalletApi } from '@/features/wallet/api';
import {
  cancelNotice, canCancel, formatDelta, formatValue, itemKey, LABEL_TEXT, type WalletEntry, type WalletItem, type WalletSummary,
} from '@/features/wallet/model';
import { useRetryKey } from '@/lib/retryKey';
import { useLoad } from '@/lib/useLoad';
import { cn } from '@/lib/utils';
import { CancelDeductDialog, IssuePassDialog, RecordEntryDialog } from './WalletDialogs';
import { DetailSection } from './DetailSection';

export function WalletPanel({ customerId }: { customerId: string }) {
  const api = useWalletApi();
  const load = useCallback(() => api.summary(customerId), [api, customerId]);
  const { state, reload } = useLoad(load, true);
  const [open, setOpen] = useState<WalletItem | null>(null);
  const [writing, setWriting] = useState<'entry' | 'pass' | null>(null);
  // 창보다 오래 사는 저장 키(결과 모름 → 창을 닫고 다시 보내도 같은 키). 결제·차감과 발급은 따로.
  const entryKey = useRetryKey();
  const passKey = useRetryKey();
  const cancelKey = useRetryKey();
  const [cancelling, setCancelling] = useState<{ entry: WalletEntry; title: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 저장 뒤 열린 내역을 새로 읽게 key를 바꾼다.
  const [saved, setSaved] = useState(0);
  const after = (item: WalletItem | null) => {
    setWriting(null);
    setCancelling(null);
    if (item) setOpen(item);
    setSaved((n) => n + 1);
    reload();
  };
  const summary = state.status === 'ok' ? state.data : null;

  return (
    // 디자인 D-1: 상세 시트 안의 한 칸(카드 테두리 없이 머리 줄 + 선). 안쪽 항목 카드(8px)는 그대로.
    <DetailSection
      title="지갑"
      action={summary && (
        <div className="flex shrink-0 gap-3 text-sm font-semibold">
          <button type="button" className="text-ink-soft" onClick={() => setWriting('pass')}>+ 횟수권</button>
          <button type="button" className="text-brand-text" onClick={() => setWriting('entry')}>+ 내역 추가</button>
        </div>
      )}
    >
      <p className="mb-3 text-sm text-ink-soft">항목을 누르면 내역이 열려요</p>
      {notice && <p role="status" className="mb-3 text-sm text-ink">{notice}</p>}
      {state.status === 'loading' && <p className="text-sm text-ink-soft">불러오는 중…</p>}
      {(state.status === 'error' || (state.status === 'ok' && state.refreshFailed)) && (
        <p role="status" className="text-sm text-ink-soft">
          지갑을 불러오지 못했어요.{' '}
          <button type="button" className="underline" onClick={reload}>
            다시 불러오기
          </button>
        </p>
      )}
      {summary && (
        <WalletCards customerId={customerId} summary={summary} open={open} saved={saved}
          onToggle={(item) => setOpen((o) => (o && itemKey(o) === itemKey(item) ? null : item))}
          onCancel={(entry, title) => { setNotice(null); setCancelling({ entry, title }); }} />
      )}
      {summary && writing === 'entry' && (
        <RecordEntryDialog customerId={customerId} summary={summary} initial={open} retryKey={entryKey} onClose={() => setWriting(null)} onReload={reload} onSaved={after} />
      )}
      {summary && writing === 'pass' && (
        <IssuePassDialog customerId={customerId} summary={summary} retryKey={passKey} onClose={() => setWriting(null)} onReload={reload} onSaved={() => after(null)} />
      )}
      {cancelling && (
        <CancelDeductDialog entry={cancelling.entry} title={cancelling.title} retryKey={cancelKey} onClose={() => setCancelling(null)}
          onReload={() => { reload(); setSaved((n) => n + 1); }}
          onSaved={(warnings) => { setNotice(cancelNotice(warnings)); after(open); }} />
      )}
    </DetailSection>
  );
}

function WalletCards({ customerId, summary, open, saved, onToggle, onCancel }: {
  customerId: string; summary: WalletSummary; open: WalletItem | null; saved: number; onToggle: (item: WalletItem) => void;
  onCancel: (entry: WalletEntry, title: string) => void;
}) {
  const cards = [
    ...summary.passes.map((p) => ({
      item: { unitType: 'sessions', passId: p.id } as WalletItem,
      kind: '횟수권', name: p.name, menu: p.menuName, value: p.remainingSessions, primary: p.isPrimary,
    })),
    { item: { unitType: 'amount' } as WalletItem, kind: '선불금 잔액', name: null, menu: null, value: summary.prepaidBalance, primary: false },
  ];
  const openKey = open && itemKey(open);
  const openCard = cards.find((c) => itemKey(c.item) === openKey);
  return (
    <div className="flex flex-col gap-3">
      <ul className="grid gap-2 sm:grid-cols-2">
        {cards.map((c) => {
          const key = itemKey(c.item);
          const negative = c.value < 0;
          const label = c.name ?? c.kind;
          return (
            <li key={key}>
              <button
                type="button"
                aria-expanded={key === openKey}
                aria-controls="wallet-history"
                aria-label={`${label} ${formatValue(c.item.unitType, c.value)}`}
                onClick={() => onToggle(c.item)}
                className={cn(
                  'flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left',
                  key === openKey ? 'border-brand-line bg-brand-weak' : 'border-line bg-surface',
                )}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex items-center gap-1.5 text-sm text-ink-soft">
                    {c.kind}
                    {c.primary && <Badge.Root tone="brand" variant="weak" size="medium"><Badge.Label>대표</Badge.Label></Badge.Root>}
                  </span>
                  {c.name && <span className="truncate text-[15px] font-semibold text-ink">{c.name}</span>}
                  {c.menu && <span className="truncate text-sm text-ink-soft">메뉴 {c.menu}</span>}
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span className={cn('text-lg font-bold tabular-nums', negative ? 'text-critical-text' : c.item.unitType === 'sessions' ? 'text-brand-text' : 'text-ink')}>
                    {formatValue(c.item.unitType, c.value)}
                  </span>
                  {negative && (
                    <Badge.Root tone="critical" variant="weak" size="medium">
                      <Badge.Label>{c.item.unitType === 'amount' ? '잔액 부족' : '횟수 부족'}</Badge.Label>
                    </Badge.Root>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {open && openCard && (
        <History key={`${openKey}:${saved}`} customerId={customerId} item={open} title={openCard.name ?? openCard.kind}
          onCancel={(entry) => onCancel(entry, openCard.name ?? '선불금')} />
      )}
    </div>
  );
}

function History({ customerId, item, title, onCancel }: {
  customerId: string; item: WalletItem; title: string; onCancel: (entry: WalletEntry) => void;
}) {
  const api = useWalletApi();
  const passId = item.unitType === 'sessions' ? item.passId : null;
  const [items, setItems] = useState<WalletEntry[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // 불러오는 중에는 다시 부르지 않는다 — [더 보기]를 두 번 누르면 같은 쪽이 두 번 붙어 거래가 두 번 있는 것처럼 보인다(#125 리뷰).
  const busy = useRef(false);
  const [loading, setLoading] = useState(false);

  const loadMore = useCallback(async (from: string | null) => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const page = await api.entries(customerId, passId ? { unitType: 'sessions', passId } : { unitType: 'amount' }, from);
      setItems((prev) => (from ? [...(prev ?? []), ...page.items] : page.items));
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [api, customerId, passId]);
  useEffect(() => {
    void loadMore(null);
  }, [loadMore]);

  return (
    <div id="wallet-history" role="region" aria-label={`${title} 내역`} className="rounded-lg border border-line bg-neutral-weak px-3 py-2">
      {failed ? (
        <p className="py-1 text-sm text-ink-soft">
          내역을 불러오지 못했어요.{' '}
          <button type="button" className="underline" onClick={() => loadMore(items ? cursor : null)}>
            다시 불러오기
          </button>
        </p>
      ) : items === null ? (
        <p className="py-1 text-sm text-ink-soft">불러오는 중…</p>
      ) : items.length === 0 ? (
        <p className="py-1 text-sm text-ink-soft">아직 내역이 없어요</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {items.map((e) => (
            <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-sm">
              <span className="text-ink-soft tabular-nums">{formatNoteTime(e.createdAt)}</span>
              <span className="text-ink">{LABEL_TEXT[e.label]}</span>
              <strong className={cn('tabular-nums', e.signedDelta < 0 ? 'text-ink' : 'text-brand-text')}>{formatDelta(e.unitType, e.signedDelta)}</strong>
              {e.memo && <span className="text-ink-soft">{e.memo}</span>}
              {/* 취소 줄은 원래 줄보다 늘 최신이라, 원래 줄이 보이면 그 취소 줄도 이미 불러와져 있다. */}
              {items.some((c) => c.reversesEntryId === e.id) && <span className="text-ink-soft">취소됨</span>}
              {canCancel(e) && (
                <button type="button" className="ml-auto min-h-11 text-sm font-semibold text-brand-text underline sm:min-h-0"
                  aria-label={`${formatNoteTime(e.createdAt)} 차감 ${formatDelta(e.unitType, e.signedDelta)} 취소`} onClick={() => onCancel(e)}>
                  차감취소
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {cursor && !failed && (
        <button type="button" disabled={loading} className="mt-1 text-sm text-ink-soft underline disabled:no-underline" onClick={() => loadMore(cursor)}>
          {loading ? '불러오는 중…' : '더 보기'}
        </button>
      )}
    </div>
  );
}
