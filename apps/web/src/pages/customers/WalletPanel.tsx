// 고객 상세의 지갑(F3 · S4, rev.3.1 §4.3 D-4, 설계 13 D5): 요약만 먼저 — 횟수권(대표 먼저)과 선불금 잔액 카드.
// 카드를 누르면 바로 아래에 그 항목의 거래 내역이 펼쳐진다(최신순, 더 보기). 음수는 실패가 아니라 빨간 경고로 보인다(§4.3-4).
// [+ 내역 추가](결제·차감)·[+ 횟수권](구매·발급)으로 쓰고, 저장하면 요약과 그 항목 내역을 다시 읽는다(설계 13 §3).
// 내역 줄에서 [고치기]·[지움]을 한다(D-138) — 차감취소 거래와 이미 취소된 차감은 뺀다. 완료 카드 차감은 24시간 안에 [차감취소]로
// 반대 거래를 걸 수 있고(설계 18), 한 번 고치면 그 버튼이 사라진다.
// 횟수권 내역 아래에서 [대표로 정하기](고객당 하나)와 [횟수권 지우기](남은 거래가 없을 때만, rev.3.1 §4.3.2)를 한다.
import { Badge } from '@seed-design/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatNoteTime } from '@/features/customers/model';
import { useWalletApi } from '@/features/wallet/api';
import {
  cancelNotice, canCancel, entryLine, formatDelta, formatValue, itemKey, LABEL_TEXT, patchNotice, type PassSummary, type WalletEntry, type WalletItem,
  type WalletSummary,
} from '@/features/wallet/model';
import { useRetryKey } from '@/lib/retryKey';
import { useLoad } from '@/lib/useLoad';
import { cn } from '@/lib/utils';
import { CancelDeductDialog, EditEntryDialog, HidePassDialog, IssuePassDialog, PrimaryPassDialog, RecordEntryDialog, VoidEntryDialog } from './WalletDialogs';
import { DetailSection } from './DetailSection';
import { LoadingState } from '@/components/states/DataState';

type EntryAction = 'cancel' | 'edit' | 'void';
type PassAction = 'primary' | 'hide';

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
  const patchKey = useRetryKey();
  const passPatchKey = useRetryKey();
  const [acting, setActing] = useState<{ action: EntryAction; entry: WalletEntry; title: string } | null>(null);
  const [passActing, setPassActing] = useState<{ action: PassAction; pass: PassSummary } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 저장 뒤 열린 내역을 새로 읽게 key를 바꾼다.
  const [saved, setSaved] = useState(0);
  const after = (item: WalletItem | null) => {
    setWriting(null);
    setActing(null);
    setPassActing(null);
    if (item) setOpen(item);
    setSaved((n) => n + 1);
    reload();
  };
  const summary = state.status === 'ok' ? state.data : null;
  const onReloadAll = () => { reload(); setSaved((n) => n + 1); };
  const acted = acting && { entry: acting.entry, onClose: () => setActing(null), onReload: onReloadAll };
  const passActed = passActing && {
    customerId, pass: passActing.pass, retryKey: passPatchKey, onClose: () => setPassActing(null), onReload: onReloadAll,
  };

  return (
    // 디자인 D-1: 상세 시트 안의 한 칸(카드 테두리 없이 머리 줄 + 선). 안쪽 항목 카드(8px)는 그대로.
    <DetailSection
      title="지갑"
      action={summary && (
        <div className="flex shrink-0 gap-3 text-sm font-semibold">
          <button type="button" className="text-brand-text hover:underline" onClick={() => setWriting('pass')}>+ 횟수권</button>
          <button type="button" className="text-brand-text hover:underline" onClick={() => setWriting('entry')}>+ 내역 추가</button>
        </div>
      )}
    >
      <p className="mb-3 text-sm text-ink-soft">항목을 누르면 내역이 열려요</p>
      {notice && <p role="status" className="mb-3 text-sm text-ink">{notice}</p>}
      {state.status === 'loading' && <LoadingState shape="line" />}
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
          onAct={(action, entry, title) => { setNotice(null); setActing({ action, entry, title }); }}
          onPassAct={(action, pass) => { setNotice(null); setPassActing({ action, pass }); }} />
      )}
      {summary && writing === 'entry' && (
        <RecordEntryDialog customerId={customerId} summary={summary} initial={open} retryKey={entryKey} onClose={() => setWriting(null)} onReload={reload} onSaved={after} />
      )}
      {summary && writing === 'pass' && (
        <IssuePassDialog customerId={customerId} summary={summary} retryKey={passKey} onClose={() => setWriting(null)} onReload={reload} onSaved={() => after(null)} />
      )}
      {acted && acting.action === 'cancel' && (
        <CancelDeductDialog {...acted} title={acting.title} retryKey={cancelKey}
          onSaved={(warnings) => { setNotice(cancelNotice(warnings)); after(open); }} />
      )}
      {acted && acting.action === 'edit' && (
        <EditEntryDialog {...acted} customerId={customerId} retryKey={patchKey}
          onSaved={(warnings) => { setNotice(patchNotice(false, warnings)); after(open); }} />
      )}
      {acted && acting.action === 'void' && (
        <VoidEntryDialog {...acted} customerId={customerId} title={acting.title} retryKey={patchKey}
          onSaved={(warnings) => { setNotice(patchNotice(true, warnings)); after(open); }} />
      )}
      {passActed && passActing.action === 'primary' && (
        <PrimaryPassDialog {...passActed} onSaved={() => { setNotice('대표 횟수권을 바꿨어요.'); after(open); }} />
      )}
      {passActed && passActing.action === 'hide' && (
        // 지운 횟수권은 요약에서 빠지니 내역도 닫는다.
        <HidePassDialog {...passActed} onSaved={() => { setNotice('횟수권을 지웠어요.'); setOpen(null); after(null); }} />
      )}
    </DetailSection>
  );
}

function WalletCards({ customerId, summary, open, saved, onToggle, onAct, onPassAct }: {
  customerId: string; summary: WalletSummary; open: WalletItem | null; saved: number; onToggle: (item: WalletItem) => void;
  onAct: (action: EntryAction, entry: WalletEntry, title: string) => void;
  onPassAct: (action: PassAction, pass: PassSummary) => void;
}) {
  const cards = [
    ...summary.passes.map((p) => ({
      item: { unitType: 'sessions', passId: p.id } as WalletItem,
      kind: '횟수권', name: p.name, menu: p.menuName, value: p.remainingSessions, primary: p.isPrimary, pass: p as PassSummary | null,
    })),
    { item: { unitType: 'amount' } as WalletItem, kind: '선불금 잔액', name: null, menu: null, value: summary.prepaidBalance, primary: false, pass: null },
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
          onAct={(action, entry) => onAct(action, entry, openCard.name ?? '선불금')}
          pass={openCard.pass} onPassAct={(action) => openCard.pass && onPassAct(action, openCard.pass)} />
      )}
    </div>
  );
}

// 폰은 손가락으로 누르기 쉽게 44px 높이·너비의 테두리 버튼, 사이 8px(12/21 사용자 QA). 웹은 밑줄 글자 그대로.
const ROW_ACTION = 'inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-line px-3 text-sm font-semibold text-brand-text sm:min-h-0 sm:min-w-0 sm:rounded-none sm:border-0 sm:px-0 sm:underline';

function History({ customerId, item, title, onAct, pass, onPassAct }: {
  customerId: string; item: WalletItem; title: string; onAct: (action: EntryAction, entry: WalletEntry) => void;
  /** 열린 항목이 횟수권이면 그 횟수권 — 내역 아래에 대표·지우기 버튼을 둔다. */
  pass: PassSummary | null; onPassAct: (action: PassAction) => void;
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
        <LoadingState shape="line" />
      ) : items.length === 0 ? (
        <p className="py-1 text-sm text-ink-soft">아직 내역이 없어요</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {items.map((e) => {
            const row = entryLine(e);
            // 취소 줄은 원래 줄보다 늘 최신이라, 원래 줄이 보이면 그 취소 줄도 이미 불러와져 있다.
            const reversed = items.some((c) => c.reversesEntryId === e.id);
            return (
              <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-sm">
                <span className="text-ink-soft tabular-nums">{formatNoteTime(e.createdAt)}</span>
                <span className="text-ink">{LABEL_TEXT[e.label]}</span>
                <strong className={cn('tabular-nums', e.signedDelta < 0 ? 'text-ink' : 'text-brand-text')}>{formatDelta(e.unitType, e.signedDelta)}</strong>
                {e.memo && <span className="text-ink-soft">{e.memo}</span>}
                {reversed && <span className="text-ink-soft">취소됨</span>}
                <span className="ml-auto flex gap-2 max-sm:mt-1 max-sm:w-full max-sm:justify-end sm:gap-3">
                  {canCancel(e) && <button type="button" className={ROW_ACTION} aria-label={`${row} 취소`} onClick={() => onAct('cancel', e)}>차감취소</button>}
                  {/* 되돌린 차감 한 쌍(차감취소 거래와 그 원래 차감)은 고치지도 지우지도 못한다(D-149). */}
                  {e.label !== 'deduct_cancel' && !reversed && (
                    <>
                      <button type="button" className={ROW_ACTION} aria-label={`${row} 고치기`} onClick={() => onAct('edit', e)}>고치기</button>
                      <button type="button" className={ROW_ACTION} aria-label={`${row} 지움`} onClick={() => onAct('void', e)}>지움</button>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {cursor && !failed && (
        <button type="button" disabled={loading} className="mt-1 text-sm text-ink-soft underline disabled:no-underline" onClick={() => loadMore(cursor)}>
          {loading ? '불러오는 중…' : '더 보기'}
        </button>
      )}
      {pass && items !== null && !failed && (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
          {!pass.isPrimary && (
            <button type="button" className={ROW_ACTION} aria-label={`${title} 대표로 정하기`} onClick={() => onPassAct('primary')}>대표로 정하기</button>
          )}
          {/* 내역은 지움 표시하지 않은 거래만 보인다 — 다 불러왔는데 비었으면 서버도 지우기를 받는다(ST-M6-28). */}
          {items.length === 0 && !cursor ? (
            <button type="button" className={ROW_ACTION} aria-label={`${title} 횟수권 지우기`} onClick={() => onPassAct('hide')}>횟수권 지우기</button>
          ) : pass.remainingSessions <= 0 && (
            // 다 쓴 횟수권도 거래가 남아 있어 지울 수 없다 — 버튼을 찾는 원장에게 이유를 보인다.
            <span className="text-sm text-ink-soft">거래가 남은 횟수권은 지울 수 없어요</span>
          )}
        </div>
      )}
    </div>
  );
}
