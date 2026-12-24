import type { ActionCard, CompletionAction, CompletionPreviewRequest, CompletionResolveRequest, CompletionResolveResult, CompletionWalletOverride, CustomerLinkCard } from '@bv/contracts';
import type { CompletionPlan } from '@bv/contracts';
import { ActionButton, AlertDialog, Badge, Field, Select, TextField } from '@seed-design/react';
import { Check, ChevronDown, ChevronLeft } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '@/components/states/DataState';
import { deductionText, expectedDeduction, followUpTitle, type ActionsApi } from '@/features/actions/api';
import { formatPhone } from '@/features/customers/model';
import { useActionsApi } from '@/features/actions/useActionsApi';
import { acceptRejectText, confirmationSmsText, customerText, hasFieldError, isChangeCancel, isHomeCard, NAVER_FOLLOW_UP_LABEL, type BookingAcceptRequest, type CardsApi, type DismissReason, type HomeCard, type HomePage } from '@/features/cards/api';
import { useCardsApi } from '@/features/cards/useCardsApi';
import type { ContactsApi } from '@/features/contacts/api';
import type { RevertApi } from '@/features/calendar/revert';
import { shopDate, smsQuietHoursMorning } from '@/features/calendar/model';
import { randomKey } from '@/features/settings/useSaveAction';
import { HttpError, isRecord, NetworkError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { useIsPhone } from '@/lib/useLayout';
import { useLoad } from '@/lib/useLoad';
import { cn } from '@/lib/utils';
import { BookingInspector, HomeCardRow, whenText, type PendingAccept } from './BookingInspector';
import { ChangeCancelInspector } from './ChangeCancelInspector';
import { CancelSmsInspector, CancelSmsRow } from './CancelSmsInspector';
import { NaverFollowUpInspector, NaverFollowUpRow } from './NaverFollowUpInspector';
import { CustomerLinkInspector, CustomerLinkRow, linkCustomer, type PendingLink } from './CustomerLinkInspector';
import { FollowUpInspector } from './FollowUpInspector';
import { RelayedInquiryInspector } from './RelayedInquiryInspector';
import { InquiryInspector } from './InquiryInspector';
import { RecentBookingsBanner } from './RecentBookings';
import { UnreadContactsBanner } from './UnreadContacts';
import { ConfirmTitle } from '@/components/ConfirmTitle';

const date = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
/**
 * 홈 자동 새로 고침(QA#15). 명세는 SSE(GET /api/events)이고 끊기면 10초마다 다시 조회한다.
 * ASSUMPTION: SSE가 아직 없어(주드 S10) 10초 주기 조회 + 화면으로 돌아올 때 조회로 대신한다.
 */
const REFRESH_MS = 10_000;
const UNDO_MS = 3_000;
const versionMessage = '그사이 다른 곳에서 내용이 바뀌었어요. 최신 상태를 다시 확인해 주세요.';
/** 열어 둔 예약·문의 카드의 버전이 올라 상세를 새로 그렸다 — 입력하던 값이 말없이 사라지지 않게 알린다. */
const cardChangedMessage = '새 연락으로 카드가 바뀌었어요. 바뀐 내용을 확인해 주세요. 입력하던 내용은 다시 채워 주세요.';
/** 409 TARGET_CHANGED: 대상 예약이 바뀌어 서버가 카드 스냅샷을 고쳤다(카드 판 +1) — 새 연락 때문이 아니다. */
const targetChangedMessage = '그사이 예약이 바뀌었어요. 지금 예약 내용을 확인해 주세요.';
const warningText: Record<string, string> = {
  MENU_MISMATCH: '메뉴 불일치', INSUFFICIENT_BALANCE: '잔액 부족', INVALID_OVERRIDE: '차감 방법을 다시 골라 주세요',
  missing_phone: '전화번호를 채워 주세요', missing_template: '사후 문자 문구가 없어요',
  missing_owner_phone: '원장 연락 번호가 없어 문자가 나가지 않아요',
  // 완료를 되돌린 뒤 다시 연 회차: 앞 회차 차감이 남아 있다(rev.3.1 §5.3-4).
  DUPLICATE_DEDUCTION: '중복 차감 주의 · 앞 회차 차감이 남아 있어요',
};
/** calendarDate: 예약을 넣었으면 [캘린더에서 보기]로 그 날짜를 연다. */
type Notice = { text: string; alert?: boolean; calendarDate?: string; sub?: string };
// 차감 수단 드롭다운·수량 칸(8px 컨트롤 곡률).
const fieldButton = 'flex h-11 w-full items-center justify-between gap-2 rounded-lg border border-control-line bg-surface px-3 text-left text-sm tabular-nums';
/** 드롭다운 값: 'pass:<횟수권 id>' | 'prepaid' | 'skipped'. 차감 방법을 정해야 하는 카드는 추천이 없다. */
const sourceOf = (plan: CompletionPlan) => plan.needsChoice ? undefined
  : plan.instrument === 'pass' ? (plan.passId ? `pass:${plan.passId}` : undefined) : plan.instrument;

export function CompletionHomePreview({ api: supplied, cards: suppliedCards, contacts, recent, sendCustomerLink }: {
  api?: ActionsApi; cards?: CardsApi | null; contacts?: ContactsApi | null; recent?: RevertApi | null; sendCustomerLink?: typeof linkCustomer;
}) {
  // 실제·가짜는 다른 창구처럼 apiMode로 고른다. 테스트는 api를 주입한다.
  const api = useActionsApi(supplied);
  // 예약·문의 카드 수락 창구. 창구가 없으면(null 주입) 수락할 수 없는 카드를 보이지 않는다.
  const cardsApi = useCardsApi(suppliedCards);
  const phone = useIsPhone();
  const chunks = useRef(1);
  const more = useRef<HomePage | null>(null);
  const refreshAfter = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const load = useCallback(async (): Promise<HomePage & { appendFailed?: true }> => {
    const previous = more.current;
    more.current = null;
    if (previous?.nextCursor) {
      try {
        const next = await api.list(previous.nextCursor);
        chunks.current += 1;
        return appendPage(previous, next);
      } catch {
        return { ...previous, appendFailed: true };
      } finally {
        setLoadingMore(false);
      }
    }
    let page = await api.list();
    for (let i = 1; i < chunks.current && page.nextCursor; i += 1) {
      page = appendPage(page, await api.list(page.nextCursor));
    }
    return page;
  }, [api]);
  const { state, reload, isLoading } = useLoad(load, true);
  const nextCursor = state.status === 'ok' ? state.data.nextCursor : null;
  const loadMore = () => {
    if (state.status !== 'ok' || !nextCursor || isLoading() || more.current) return;
    more.current = state.data;
    setLoadingMore(true);
    reload();
  };
  const [selected, select] = useState<string>();
  const [search, setSearch] = useSearchParams();
  const requestedCard = search.get('card');
  const [notice, notify] = useState<Notice>();
  // [치우기] 3초 실행 취소(S3-R3): 화면에서만 먼저 빼고 3초가 지나야 서버에 보낸다 — 취소하면 아무것도 바뀌지 않는다.
  // 카드마다 따로 센다: 다른 카드를 치워도 앞 카드의 3초와 [실행 취소]는 그대로다.
  const [hidden, setHidden] = useState<string[]>([]);
  // done = 3초가 지나 보냈다. [실행 취소]만 빼고 줄은 남긴다 — 줄이 빠지면 목록이 올라와 같은 자리를 누른 손가락에 다른 카드가 열린다(12/21 사용자 QA).
  // 남은 줄은 원장이 다음 카드를 고를 때 치운다.
  const [undoables, setUndoables] = useState<{ id: string; label: string; done?: true }[]>([]);
  useEffect(() => {
    if (selected !== undefined) setUndoables((list) => list.some((undo) => undo.done) ? list.filter((undo) => !undo.done) : list);
  }, [selected]);
  const pendingDismiss = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; send: () => void }>());
  useEffect(() => {
    const waiting = pendingDismiss.current;
    return () => { for (const { send } of [...waiting.values()]) send(); }; // 3초 안에 화면을 떠나면 남은 치우기는 바로 보낸다
  }, []);
  // 결과를 모르는(5xx·네트워크) 완료·치우기는 같은 키로 다시 보낸다 — 서버가 처리했다면 처음 결과를 돌려준다(수락과 같은 방식).
  const unsettled = useRef(new Map<string, string>());
  const resultNotice = notice && (
    <p role={notice.alert ? 'alert' : 'status'} className="border-b border-line px-4 py-3 text-sm">
      {notice.text}
      {notice.calendarDate && <Link to={`/calendar?date=${notice.calendarDate}`} className="ml-2 font-semibold text-brand-text underline">캘린더에서 보기</Link>}
      {notice.sub && <span className="mt-1 block text-ink-soft">{notice.sub}</span>}
    </p>
  );
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const showMobileDetail = phone && selected !== undefined;
  const returnToQueue = () => {
    const rowId = `completion-card-${selected}`;
    select(undefined);
    requestAnimationFrame(() => (document.getElementById(rowId) ?? queueHeading.current)?.focus());
  };
  // PC 옆 상세도 Esc로 닫는다(사용자 QA U08). 입력칸·열린 선택 메뉴 안의 Esc는 그쪽 몫이라 건드리지 않는다.
  useEffect(() => {
    if (selected === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if ((event.target as HTMLElement | null)?.closest('input, textarea, select, [role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
      returnToQueue();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected, returnToQueue]);
  // 완료 카드 + S6-12 보완 카드([빈칸 채우기]·[다시 보내기]·병합 선택) + 예약·문의 카드(F01). 모르는 종류는 건너뛴다.
  const cards = state.status === 'ok'
    ? state.data.items.filter((item): item is ActionCard | HomeCard | CustomerLinkCard => !hidden.includes(item.id) && (isHomeCard(item) ? !!cardsApi
      : item.kind === 'completion_cycle' || item.kind === 'sms_follow_up' || item.kind === 'choice' || item.kind === 'customer_link')) : [];
  // 그리지 못한 카드(웹이 모르는 종류)는 장수만 알린다 — 안 보인 채 만료되지 않게(v2.6.2 AC-WEB-1, DEC-025).
  const unshown = state.status === 'ok' ? state.data.items.filter(({ id }) => !hidden.includes(id)).length - cards.length : 0;
  const card = cards.find(({ id }) => id === selected);
  const foundRequested = !!requestedCard && cards.some(({ id, kind }) => id === requestedCard && kind === 'customer_link');
  useEffect(() => {
    if (!foundRequested || !requestedCard) return;
    select(requestedCard);
    setSearch((query) => {
      const next = new URLSearchParams(query);
      next.delete('card');
      return next;
    }, { replace: true });
  }, [foundRequested, requestedCard, setSearch]);
  // 열어 둔 카드가 다른 기기에서 처리돼 새 목록에서 빠졌다 — 상세가 말없이 사라지지 않게 안내한다(입력값은 버린다).
  const gone = selected !== undefined && state.status === 'ok' && !card;
  // 예약·문의 카드는 목록에서 빠졌다고 "처리됨"이라 하지 않는다 — 대체·만료·내 수락일 수 있다(설계 20 §4-1 5번).
  const selectedHome = useRef(false);
  const homeId = card && isHomeCard(card) ? card.id : undefined;
  const homeVersion = card && isHomeCard(card) ? card.cardVersion : undefined;
  const seen = useRef<{ id?: string; version?: number }>({});
  // TARGET_CHANGED가 올린 카드 판: 이 판으로 다시 그릴 때는 "새 연락" 알림을 내지 않는다.
  const targetBumped = useRef(new Map<string, number>());
  useEffect(() => {
    if (homeId && seen.current.id === homeId && seen.current.version !== homeVersion
      && targetBumped.current.get(homeId) !== homeVersion) notify({ alert: true, text: cardChangedMessage });
    seen.current = { id: homeId, version: homeVersion };
  }, [homeId, homeVersion]);
  // 결과를 모르는 수락: 상세가 닫히거나 카드가 목록에서 빠져도 최초 본문·키 그대로 다시 보낸다(설계 20 D14).
  // shortcut: 메모리 보관이라 새로고침하면 사라진다 — 본문에 이름·번호가 있어 브라우저 저장소에는 두지 않는다.
  const [pendingAccepts, setPendingAccepts] = useState<Record<string, PendingAccept>>({});
  // 서버가 빈 칸을 다르게 봤을 때(422 BLANKS_UNCONFIRMED) 상세를 새로 열어 빈 칸 확인을 처음부터 다시 받는다.
  const [reask, setReask] = useState(0);
  const [acceptErrors, setAcceptErrors] = useState<Record<string, { request: BookingAcceptRequest; sourceVersion: number; error: HttpError }>>({});
  const activeAccepts = useRef(new Set<string>());
  const errorEntry = card && isHomeCard(card) ? acceptErrors[card.id] : undefined;
  const cardError = errorEntry && (errorEntry.sourceVersion === homeVersion || errorEntry.request.cardVersion === homeVersion || errorEntry.error.details.cardVersion === homeVersion)
    ? errorEntry : undefined;
  const clearAcceptError = (id: string) => setAcceptErrors((all) => {
    const next = { ...all };
    delete next[id];
    return next;
  });
  const [nameError, setNameError] = useState<{ id: string; version: number; error: HttpError }>();
  const currentNameError = nameError?.id === homeId && nameError?.version === homeVersion ? nameError?.error : undefined;
  const reportedName = currentNameError?.code === 'NAME_UNCONFIRMED' ? currentNameError.details : undefined;
  const nameMismatch = isRecord(reportedName) && typeof reportedName.rosterName === 'string' && typeof reportedName.contactName === 'string'
    ? { rosterName: reportedName.rosterName, contactName: reportedName.contactName } : undefined;
  const orphans = Object.values(pendingAccepts).filter((entry) => entry.unknown && !cards.some(({ id }) => id === entry.cardId));
  const refreshList = () => { if (isLoading() || more.current) refreshAfter.current = true; else reload(); };
  const [pendingLinks, setPendingLinks] = useState<Record<string, PendingLink>>({});
  const activeLinks = useRef(new Set<string>());
  async function sendLink(entry: PendingLink, onError?: (error: unknown) => void) {
    if (activeLinks.current.has(entry.id)) return;
    activeLinks.current.add(entry.id);
    const put = (next?: PendingLink) => setPendingLinks((all) => {
      const rest = { ...all };
      delete rest[entry.id];
      return next ? { ...rest, [entry.id]: next } : rest;
    });
    const finish = (text: string, { alert, keep }: { alert?: boolean; keep?: boolean } = {}) => {
      if (!keep) setHidden((ids) => [...ids, entry.id]);
      select((id) => id === entry.id ? undefined : id);
      notify({ text, alert });
      refreshList();
    };
    put({ ...entry, sending: true });
    try {
      const result = await (sendCustomerLink ?? linkCustomer)(entry.id, entry.body, entry.key);
      put();
      if (result.outcome === 'later') finish('고객 연결을 나중으로 미뤘어요. 손님 확인 카드는 목록에 남아 있어요.', { keep: true });
      else finish('예약에 고객을 연결했어요.');
    } catch (error) {
      if (error instanceof NetworkError || (error instanceof HttpError && error.status >= 500)) {
        put({ ...entry, sending: false, unknown: true });
        return;
      }
      put();
      if (error instanceof HttpError && (error.code === 'INVALID_TRANSITION' || error.status === 404)) {
        finish('그사이 예약이 바뀌었거나 이미 처리됐어요. 목록을 다시 불러왔어요.', { alert: true });
      } else if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') {
        notify({ text: '그사이 카드 내용이 바뀌었어요. 다시 불러올게요.', alert: true });
        refreshList();
      } else if (onError) {
        onError(error);
      } else {
        notify({ text: '고객을 연결하지 못했어요. 카드 목록을 다시 확인해 주세요.', alert: true });
      }
    } finally {
      activeLinks.current.delete(entry.id);
    }
  }
  const linkRetries = Object.values(pendingLinks).filter((entry) => entry.unknown && entry.id !== card?.id).map((entry) => (
    <p key={entry.id} role="status" className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-sm">
      {entry.label} 고객 연결 결과를 확인하지 못했어요.
      <ActionButton variant="neutralWeak" size="small" loading={entry.sending} disabled={entry.sending}
        onClick={() => void sendLink(entry)}>다시 확인</ActionButton>
    </p>
  ));
  // 예약 카드 수락에 성공하면 "최근 등록한 예약" 띠도 바로 다시 읽는다(설계 24 §8-1, 10초를 기다리지 않게).
  const [accepted, setAccepted] = useState(0);
  async function sendAccept(entry: PendingAccept) {
    if (!cardsApi || entry.sending || activeAccepts.current.has(entry.cardId)) return;
    activeAccepts.current.add(entry.cardId);
    const put = (next?: PendingAccept) => setPendingAccepts((all) => {
      const rest = { ...all };
      delete rest[entry.cardId];
      return next ? { ...rest, [entry.cardId]: next } : rest;
    });
    const close = () => select((id) => id === entry.cardId ? undefined : id);
    put({ ...entry, sending: true });
    try {
      const result = await cardsApi.accept(entry.cardId, entry.body, entry.key);
      put();
      setNameError((prior) => prior?.id === entry.cardId ? undefined : prior);
      setAccepted((n) => n + 1);
      clearAcceptError(entry.cardId);
      setHidden((ids) => [...ids, entry.cardId]);
      const overlap = result.kind !== 'booking_cancel' && result.warnings.length ? ` 겹치는 일정·시간 경고 ${result.warnings.length}건이 있어요.` : '';
      const text = result.kind === 'booking_cancel' ? `${entry.label} 예약을 취소했어요.`
        : result.kind === 'booking_change' ? `${entry.label} 예약을 변경했어요. ${whenText(result.previousStartAt)} → ${whenText(result.startAt)}.${overlap}`
        : `${entry.label} 예약을 넣었어요.${overlap}`;
      notify({ text, calendarDate: result.kind !== 'booking_cancel' ? shopDate(Date.parse(result.startAt)) : undefined,
        sub: confirmationSmsText(result.confirmationSms) });
      close();
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) {
        put({ ...entry, sending: false, unknown: true });
        notify({ alert: true, text: '수락 결과를 확인하지 못했어요. [다시 확인]을 눌러 주세요.' });
        return;
      }
      put();
      if (error.code === 'TARGET_CHANGED' || error.code === 'TARGET_CANCELLED') {
        setAcceptErrors((all) => ({ ...all, [entry.cardId]: { request: entry.body, error,
          sourceVersion: all[entry.cardId]?.error.details.cardVersion === entry.body.cardVersion
            ? all[entry.cardId]!.sourceVersion : entry.body.cardVersion } }));
        if (error.code === 'TARGET_CHANGED') {
          notify({ alert: true, text: targetChangedMessage });
          if (typeof error.details.cardVersion === 'number') targetBumped.current.set(entry.cardId, error.details.cardVersion);
          else refreshList();
        }
        return;
      }
      if (error.code === 'VERSION_CONFLICT') {
        // 같은 카드를 열어 둔 채 다시 불러온다 — 상세는 카드 버전이 바뀌면 새로 열린다.
        notify({ alert: true, text: cardChangedMessage });
      } else if (error.code === 'IDEMPOTENCY_KEY_REUSED') {
        // 첫 요청이 저장됐을 수 있다 — 새 키로 저절로 다시 보내지 않고 목록을 다시 읽어 확인하게 한다(api-rules R5).
        notify({ alert: true, text: '수락 결과를 확인하지 못했어요. 목록을 다시 불러왔어요.' });
      } else if (error.status === 422) {
        if (error.code === 'NAME_UNCONFIRMED' || (error.code === 'VALIDATION_FAILED' && hasFieldError(error, 'nameCheck.name'))) {
          setNameError({ id: entry.cardId, version: entry.body.cardVersion, error });
        }
        notify({ alert: true, text: acceptRejectText(error) });
        if (error.code !== 'BLANKS_UNCONFIRMED' && error.code !== 'NAME_UNCONFIRMED') return;
        setReask((n) => n + 1);
      } else if (error.code === 'PHONE_IN_USE') {
        // 카드는 그대로 남는 실패(카드 계약 409) — 상세를 열어 두어 원장이 넣은 번호를 고칠 수 있게 한다(FollowUpInspector와 같은 문구).
        notify({ alert: true, text: '다른 고객이 쓰는 번호예요. 고객 화면에서 확인해 주세요.' });
        return;
      } else {
        // ASSUMPTION: 만료(M5-R5) 안내 문구는 정본에 없다.
        notify({ alert: true, text: error.code === 'CARD_EXPIRED' ? '시간이 지나 만료된 카드예요.' : '이미 처리됐거나 바뀐 카드예요.' });
        close();
      }
    } finally {
      activeAccepts.current.delete(entry.cardId);
    }
    refreshList();
  }
  const acceptCard = (target: HomeCard, body: BookingAcceptRequest) => {
    // 원장이 [수정]으로 넣은 이름(changes.customerName)도 안내에 쓴다 — 번호로 부르지 않게(QA 12/20).
    const name = body.nameCheck?.choice === 'rename' ? body.nameCheck.name
      : body.changes.customerName ?? customerText(target.customer);
    void sendAccept({ cardId: target.id, body, key: randomKey(), label: `${name}님` });
  };
  function sendOnce(slot: string, send: (key: string) => Promise<void>): Promise<void> {
    const key = unsettled.current.get(slot) ?? randomKey();
    unsettled.current.set(slot, key);
    return send(key).then(() => { unsettled.current.delete(slot); }, (error: unknown) => {
      if (error instanceof HttpError && error.status < 500) unsettled.current.delete(slot);
      throw error;
    });
  }
  function sendCard(cardsApi: CardsApi, action: 'complete' | 'dismiss', target: HomeCard, reason?: DismissReason): Promise<void> {
    const slot = `${action}:${target.id}:${target.cardVersion}${reason ? `:${reason}` : ''}`;
    return sendOnce(slot, (key) => {
      if (action === 'complete') return cardsApi.complete(target.id, target.cardVersion, key);
      return reason ? cardsApi.dismiss(target.id, target.cardVersion, key, reason) : cardsApi.dismiss(target.id, target.cardVersion, key);
    });
  }
  // 문의 [문자 앱 열기] → 완료로 내림(D-117). 실패해도 문자 앱은 이미 열렸다 — 목록을 다시 읽어 맞춘다.
  function completeInquiry(target: HomeCard) {
    if (!cardsApi) return;
    select((id) => id === target.id ? undefined : id);
    notify({ text: `${customerText(target.customer)}님 문의를 완료로 내렸어요.` });
    sendCard(cardsApi, 'complete', target)
      .catch(() => notify({ alert: true, text: '문의 완료를 확인하지 못했어요. 목록을 다시 불러왔어요.' }))
      .finally(refreshList);
  }
  const unhide = (id: string) => setHidden((ids) => ids.filter((other) => other !== id));
  // [실행 취소]에 있던 포커스가 버튼과 함께 사라지지 않게 목록 제목으로 옮긴다.
  const keepFocus = (id: string) => { if (document.activeElement?.id === undoId(id)) queueHeading.current?.focus(); };
  const dropUndo = (id: string) => {
    keepFocus(id);
    setUndoables((list) => list.filter((undo) => undo.id !== id));
  };
  const settleUndo = (id: string) => {
    keepFocus(id);
    setUndoables((list) => list.map((undo) => undo.id === id ? { ...undo, done: true } : undo));
  };
  // 완료 카드도 같은 [치우기]·3초 실행 취소(D-133). 서버 S10 dismiss는 3초가 지난 뒤 한 번만 보낸다.
  function dismissCard(target: HomeCard | CompletionAction, reason?: DismissReason) {
    if (pendingDismiss.current.has(target.id)) return;
    const request = !isHomeCard(target)
      ? () => sendOnce(`dismiss:${target.id}:${target.cardVersion}`, (key) => api.dismiss(target.id, target.cardVersion, key))
      : cardsApi && (() => sendCard(cardsApi, 'dismiss', target, reason));
    if (!request) return;
    const send = () => {
      clearTimeout(timer);
      pendingDismiss.current.delete(target.id);
      settleUndo(target.id);
      request()
        .catch((error: unknown) => {
          dropUndo(target.id);
          unhide(target.id);
          notify({ alert: true, text: error instanceof HttpError && error.status < 500 ? '그사이 바뀐 카드예요. 목록을 다시 불러왔어요.' : '치우지 못했어요. 다시 눌러 주세요.' });
        })
        .finally(refreshList);
    };
    const timer = setTimeout(send, UNDO_MS);
    pendingDismiss.current.set(target.id, { timer, send });
    setHidden((ids) => [...ids, target.id]);
    const label = isHomeCard(target) ? `${customerText(target.customer)}님 ${target.kind === 'inquiry' ? '문의' : target.kind === 'booking_revert_sms' ? '취소 문자 카드' : target.kind === 'follow_up' ? NAVER_FOLLOW_UP_LABEL[target.reason] : '예약 카드'}` : `${target.customerName}님 완료 카드`;
    setUndoables((list) => [...list, { id: target.id, label }]);
    select((id) => id === target.id ? undefined : id);
    // 누른 [치우기]가 사라진다 — 키보드·화면 읽기 사용자가 3초 안에 닿게 [실행 취소](없으면 목록 제목)로 옮긴다.
    requestAnimationFrame(() => (document.getElementById(undoId(target.id)) ?? queueHeading.current)?.focus());
  }
  function undoDismiss(id: string) {
    const waiting = pendingDismiss.current.get(id);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    pendingDismiss.current.delete(id);
    unhide(id);
    setUndoables((list) => list.filter((undo) => undo.id !== id));
    requestAnimationFrame(() => (document.getElementById(`completion-card-${id}`) ?? queueHeading.current)?.focus());
  }
  function report(result: Notice, close?: boolean) {
    notify(result);
    if (!close || !card) return;
    select((id) => id === card.id ? undefined : id);
    refreshList();
  }
  useEffect(() => {
    // 앞 요청이 아직 안 끝났으면 건너뛴다 — 다시 부르면 그 응답을 버려 느린 서버에서는 목록이 영영 안 바뀐다.
    // focus·visibilitychange가 함께 와도 한 번만 부른다.
    const refresh = () => { if (document.visibilityState === 'visible' && !isLoading() && !more.current) reload(); };
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [reload, isLoading]);
  useEffect(() => {
    if (refreshAfter.current && !isLoading()) {
      refreshAfter.current = false;
      reload();
    }
  }, [state, isLoading, reload]);
  return (
    <div className="px-4 py-6 md:px-6">
      {unshown > 0 && (
        // 새로 고쳐도 웹이 모르는 종류는 계속 못 그리므로 장수만 알린다(DEC-025).
        <p role="status" className="mb-3 rounded-xl border border-line px-4 py-2 text-sm">
          표시하지 못한 카드 {unshown}장이 있어요.
        </p>
      )}
      <UnreadContactsBanner api={contacts} />
      <RecentBookingsBanner api={recent} refresh={accepted} />
      <Link to="/home/auto-applied" className="mb-3 inline-flex min-h-11 items-center text-sm font-semibold text-brand-text">최근 자동 반영 보기</Link>
      {/* 웹 시트 12px 곡률, 안쪽은 1px 선으로만 나눈다(디자인 가이드 §3.2). */}
      <div className="grid items-start overflow-hidden rounded-xl border border-line md:grid-cols-[7fr_5fr]">
        <section aria-labelledby="completion-queue-heading" hidden={showMobileDetail}>
          <h1 id="completion-queue-heading" ref={queueHeading} tabIndex={-1} className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">
            내가 허가할 일 <span className="ml-2 tabular-nums text-brand-text">{cards.length}</span>
          </h1>
          {!showMobileDetail && resultNotice}
          {!showMobileDetail && linkRetries}
          {state.status === 'ok' && requestedCard && !foundRequested && (
            <p role="status" className="border-b border-line px-4 py-3 text-sm">
              {nextCursor ? '이 목록에서 손님 확인 카드를 찾지 못했어요. 더 보기를 눌러 주세요.'
                : '손님 확인 카드를 찾지 못했어요. 이미 처리됐을 수 있어요.'}
            </p>
          )}
          {undoables.map((undo) => (
            // 3초가 지나도 같은 높이로 남는다(위 done 설명).
            <p key={undo.id} role="status" className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2 text-sm">
              {undo.label}를 치웠어요.
              {!undo.done && <ActionButton id={undoId(undo.id)} aria-label={`${undo.label} 치우기 실행 취소`} variant="neutralWeak" size="small"
                onClick={() => undoDismiss(undo.id)}>실행 취소</ActionButton>}
            </p>
          ))}
          {orphans.map((entry) => (
            <p key={entry.cardId} role="status" className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-sm">
              {entry.label} 수락 결과를 확인하지 못했어요.
              <ActionButton variant="neutralWeak" size="small" loading={entry.sending} onClick={() => void sendAccept(entry)}>다시 확인</ActionButton>
            </p>
          ))}
          {state.status === 'loading' && <LoadingState label="불러오는 중이에요." />}
          {state.status === 'error' && <ErrorState onRetry={reload} />}
          {!showMobileDetail && state.status === 'ok' && state.refreshFailed && (
            <p role="status" className="border-b border-line px-4 py-3 text-sm">최신 목록을 불러오지 못했어요.</p>
          )}
          {state.status === 'ok' && (cards.length === 0 && !nextCursor ? <EmptyState title="대기 중인 완료 카드가 없어요" /> : (
            <ul className="divide-y divide-line">
              {cards.map((item) => (
                <li key={item.id}>
                  <button type="button" id={`completion-card-${item.id}`} aria-expanded={item.id === selected} onClick={() => { if (item.id === selected) { returnToQueue(); return; } select(item.id); selectedHome.current = isHomeCard(item); notify(undefined); }}
                    className={`block min-h-20 w-full px-4 py-3 text-left ${item.id === selected ? 'bg-brand-weak ring-1 ring-inset ring-brand-line' : 'hover:bg-neutral-weak'}`}>
                    {item.kind === 'booking_revert_sms' ? <CancelSmsRow card={item} /> : item.kind === 'follow_up' ? <NaverFollowUpRow card={item} /> : isHomeCard(item) ? <HomeCardRow card={item} /> : item.kind === 'customer_link' ? <CustomerLinkRow card={item} /> : <>
                    <span className="flex flex-wrap items-center gap-x-2 text-sm">
                      <strong className="text-base">{item.customerName}</strong> {item.menuName}
                      <time dateTime={item.appointmentStartAt} className="tabular-nums text-ink-soft">{date.format(new Date(item.appointmentStartAt))}</time>
                      {item.kind === 'completion_cycle' && <span className="hidden text-sm font-semibold text-brand-text lg:inline">종료 5분 전 자동 준비</span>}
                    </span>
                    <span className="mt-1 block text-sm text-ink-soft">
                      {item.kind !== 'completion_cycle' ? followUpTitle[item.category]
                        : item.deduction.needsChoice ? '차감 방법을 골라 주세요' : deductionText(item.deduction)}
                    </span>
                    </>}
                  </button>
                </li>
              ))}
            </ul>
          ))}
          {nextCursor && (
            <div className="grid gap-2 border-t border-line p-3">
              {state.status === 'ok' && state.data.appendFailed && <p role="status" className="text-sm">다음 카드를 불러오지 못했어요.</p>}
              <ActionButton variant="neutralWeak" size="medium" loading={loadingMore} onClick={loadMore}>더 보기</ActionButton>
            </div>
          )}
        </section>
        {showMobileDetail && (
          <div className="border-b border-line px-4 py-1">
            <button type="button" className="flex min-h-11 items-center gap-1 text-sm font-semibold text-brand-text" onClick={returnToQueue}>
              <ChevronLeft aria-hidden size={18} /> 목록으로
            </button>
            {resultNotice}
            {linkRetries}
            {state.status === 'ok' && state.refreshFailed && (
              <p role="status" className="pb-2 text-sm text-ink-soft">최신 목록을 불러오지 못했어요.</p>
            )}
          </div>
        )}
        {card && (card.kind === 'booking_registration'
            ? <BookingInspector key={`${card.id}:${card.cardVersion}:${reask}`} card={nameMismatch ? { ...card, nameMismatch } : card}
              renameRejected={currentNameError?.code === 'VALIDATION_FAILED'}
              onRenameEdit={() => { if (currentNameError?.code === 'VALIDATION_FAILED') setNameError(undefined); }}
              pending={pendingAccepts[card.id]} api={cardsApi!}
              onAccept={(body) => acceptCard(card, body)} onRetry={() => { const entry = pendingAccepts[card.id]; if (entry) void sendAccept(entry); }} onDismiss={(reason) => dismissCard(card, reason)} />
            : isChangeCancel(card) ? <ChangeCancelInspector key={`${card.id}:${cardError?.sourceVersion ?? card.cardVersion}`}
              card={card} api={cardsApi!} pending={pendingAccepts[card.id]} conflict={cardError}
              onAccept={(body) => acceptCard(card, body)} onRetry={() => { const entry = pendingAccepts[card.id]; if (entry) void sendAccept(entry); }}
              onDismiss={(cardVersion, reason) => dismissCard({ ...card, cardVersion }, reason)} />
            : card.kind === 'booking_revert_sms' ? <CancelSmsInspector key={`${card.id}:${card.cardVersion}`} card={card}
              resolve={(key) => cardsApi!.resolveCancelSms(card.id, card.cardVersion, key)} report={report} onDismiss={() => dismissCard(card)} />
            : card.kind === 'follow_up' ? <NaverFollowUpInspector key={`${card.id}:${card.cardVersion}`} card={card}
              confirm={(key) => cardsApi!.confirmNaverFollowUp(card.id, card.cardVersion, key)} report={report} onDismiss={() => dismissCard(card)} />
            : card.kind === 'inquiry' && card.relayed ? <RelayedInquiryInspector key={`${card.id}:${card.cardVersion}`} card={card} api={cardsApi!} onDismiss={(reason) => dismissCard(card, reason)} />
            : card.kind === 'inquiry' ? <InquiryInspector key={`${card.id}:${card.cardVersion}`} card={card} api={cardsApi!} onOpened={() => completeInquiry(card)} onDismiss={(reason) => dismissCard(card, reason)} />
            : card.kind === 'customer_link' ? <CustomerLinkInspector key={`${card.id}:${card.cardVersion}`} card={card}
              pending={pendingLinks[card.id]}
              onSubmit={(body, onError) => void sendLink({ id: card.id, label: card.guestName, body, key: randomKey(), sending: false }, onError)}
              onRetry={(onError) => { const entry = pendingLinks[card.id]; if (entry) void sendLink(entry, onError); }} />
            : card.kind === 'completion_cycle' ? <Inspector key={card.id} api={api} card={card} report={report} onDismiss={dismissCard} />
            : <FollowUpInspector key={card.id} api={api} card={card} report={report} />)}
        {gone && (
          <p role="status" className="border-t border-line p-4 text-sm text-ink-soft md:border-t-0 md:border-l">
            {selectedHome.current ? '현재 목록에서 이 카드를 볼 수 없어요. 처리됐거나 바뀌었을 수 있어요.'
              : nextCursor ? '현재 목록에서 이 카드를 찾을 수 없어요.' : '다른 곳에서 처리된 카드예요.'}
          </p>
        )}
        {!card && !gone && cards.length > 0 && (
          <p className="hidden border-l border-line p-4 text-sm text-ink-soft md:block">카드를 고르면 차감과 사후 문자를 확인할 수 있어요.</p>
        )}
      </div>
    </div>
  );
}

/** 수락 응답의 확정 차감 한 줄: "횟수권 1회 차감 · 남은 4회", "선불금 50,000원 차감 · 잔액 100,000원". 남은 값이 없으면(null) 뒤쪽을 뺀다. */
export function settledText(
  deduction: Extract<CompletionResolveResult, { outcome: 'resolved' }>['deduction'],
  passes?: { id: string; name: string }[],
): string {
  if (deduction.instrument === 'skipped') return '차감 없음';
  if (deduction.instrument === 'pass') {
    const name = passes?.find(({ id }) => id === deduction.passId)?.name ?? '횟수권';
    return `${name} ${deduction.quantity}회 차감${deduction.remainingSessions === null ? '' : ` · 남은 ${deduction.remainingSessions}회`}`;
  }
  return `선불금 ${deduction.quantity.toLocaleString('ko-KR')}원 차감${deduction.prepaidBalance === null ? '' : ` · 잔액 ${deduction.prepaidBalance.toLocaleString('ko-KR')}원`}`;
}

const undoId = (cardId: string) => `undo-dismiss-${cardId}`;

function appendPage(first: HomePage, next: HomePage): HomePage {
  const seen = new Set(first.items.map(({ id }) => id));
  return { items: [...first.items, ...next.items.filter(({ id }) => !seen.has(id))], nextCursor: next.nextCursor };
}

// 명세 인라인 수정: 금액 1,000만 원 또는 100회를 넘으면 한 번 확인한다.
const MAX_USUAL_AMOUNT = 10_000_000;
const MAX_USUAL_SESSIONS = 100;

function Inspector({ api, card: latestCard, report, onDismiss }: {
  api: ActionsApi; card: CompletionAction; report: (notice: Notice, close?: boolean) => void; onDismiss: (card: CompletionAction) => void;
}) {
  // 상세를 열 때 본 버전을 유지해 편집 중 다른 변경이 일어나면 서버가 충돌을 알려준다.
  const [card] = useState(latestCard);
  const [name, setName] = useState<string>();
  const [phone, setPhone] = useState<string>();
  const [method, setMethod] = useState('');
  const [passPick, setPassPick] = useState<string>();
  const [quantity, setQuantity] = useState(String(card.deduction.quantity || 1));
  // 시안처럼 평소엔 차감 요약 + [변경]만. 차감 방법을 정해야 하는 카드는 처음부터 펼친다.
  const [editing, setEditing] = useState(false);
  const choosing = !!card.deduction.needsChoice;
  const [revision, refresh] = useState(0);
  const [notice, notify] = useState<Notice>();
  const [sending, setSending] = useState(false);
  // 비정상으로 큰 수치는 수락 전에 한 번 묻는다. 확인한 수단·수치는 다시 묻지 않는다.
  const [confirming, setConfirming] = useState(false);
  const [confirmedLarge, setConfirmedLarge] = useState<string>();
  const busy = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const retryKey = useRetryKey();
  useEffect(() => { panel.current?.focus(); }, []);
  const { state: phoneState } = useLoad(useCallback(() => api.phone(card), [api, card]));
  const { state: walletState } = useLoad(useCallback(() => api.wallet(card.customerId), [api, card.customerId]));
  const savedPhone = phoneState.status === 'ok' ? phoneState.data : null;
  const wallet = walletState.status === 'ok' ? walletState.data : undefined;
  const passId = passPick ?? wallet?.passes[0]?.id;
  const sources = [...(wallet?.passes ?? []).map(({ id }) => `pass:${id}`), 'prepaid', 'skipped'];
  const selectedSource = method === '' ? sourceOf(card.deduction) : method === 'pass' ? (passId && `pass:${passId}`) : method;
  function sourceLabel(source: string) {
    if (source === 'skipped') return '차감 안 함 (일반 방문)';
    if (source === 'prepaid') return wallet ? `선불금 (현재 ${wallet.prepaidBalance.toLocaleString('ko-KR')}원)` : '선불금';
    const found = wallet?.passes.find(({ id }) => `pass:${id}` === source);
    return found ? `${found.name} (현재 ${found.remainingSessions}회)` : '횟수권';
  }
  function pickSource(source: string, nextQuantity?: string) {
    if (source.startsWith('pass:')) { setMethod('pass'); setPassPick(source.slice(5)); } else setMethod(source);
    const recommended = card.deduction.instrument === 'prepaid' ? String(card.deduction.quantity) : '';
    setQuantity(nextQuantity ?? (source === 'prepaid' ? recommended : '1'));
  }
  const draft = useMemo<CompletionPreviewRequest>(() => {
    let walletOverride: CompletionWalletOverride | undefined;
    if (method === 'pass' && passId) walletOverride = { instrument: 'pass', passId, sessions: Number(quantity) };
    if (method === 'prepaid') walletOverride = { instrument: 'prepaid', amount: Number(quantity) };
    if (method === 'skipped') walletOverride = { instrument: 'skipped' };
    // 빈 번호는 보내지 않는다: 서버는 customerPhone: null을 "고객 번호 지우기"로 저장한다(S6 승인 → 고객 수정).
    // 번호가 없으면 서버가 완료·차감을 확정하고 문자는 보완 카드로 넘긴다.
    return { cardVersion: card.cardVersion, customerVersion: card.customerVersion, customerName: name,
      customerPhone: phone?.trim() ? phone : undefined, walletOverride };
  }, [card.cardVersion, card.customerVersion, name, phone, method, passId, quantity]);
  // 입력이 멈춘 뒤 300ms에 미리 보기를 부른다 — 글자마다 서버를 부르지 않게.
  const [input, setInput] = useState(draft);
  useEffect(() => {
    const timer = setTimeout(() => setInput(draft), 300);
    return () => clearTimeout(timer);
  }, [draft]);
  const load = useCallback(async () => {
    try { return { input, revision, preview: await api.preview(card.id, input) }; }
    catch (error) {
      if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') return { input, revision, changed: true };
      throw error;
    }
  }, [api, card.id, input, revision]);
  const { state, reload } = useLoad(load);
  const current = state.status === 'ok' && state.data.input === input && state.data.revision === revision ? state.data : undefined;
  const preview = current?.preview;
  const plan = preview?.deduction;
  const expected = plan && expectedDeduction(plan);
  const positive = /^\d+$/.test(quantity) && Number.isSafeInteger(Number(quantity)) && Number(quantity) >= 1;
  const quantityValid = method === 'pass' ? positive && !!passId : method === 'prepaid' ? positive : true;
  const canApprove = !!expected && !plan?.needsChoice && quantityValid && input === draft && !sending;
  const largeKey = plan && plan.instrument !== 'skipped'
    && plan.quantity > (plan.instrument === 'pass' ? MAX_USUAL_SESSIONS : MAX_USUAL_AMOUNT)
    ? `${plan.instrument}:${plan.passId ?? ''}:${plan.quantity}` : undefined;
  const unit = plan?.instrument === 'pass' ? '회' : '원';
  // 선불금이 있는데 자동 차감안이 '생략'이면 이유를 알린다(QA#9·10) — 3단 매칭 2순위는 메뉴 기본가로 뺀다(rev.3.1 §5.2).
  const autoSkipped = !method && (plan ?? card.deduction).instrument === 'skipped' && !(plan ?? card.deduction).needsChoice;
  const skipReason = autoSkipped && wallet && wallet.prepaidBalance > 0 && !wallet.passes.some(({ remainingSessions }) => remainingSessions > 0)
    ? `${card.menuName ? '메뉴 가격이 비어 있어' : '예약에 메뉴가 없어'} 선불금에서 뺄 금액을 몰라 차감을 생략했어요. [변경]에서 금액을 정할 수 있어요.`
    : undefined;

  function requestApprove() {
    if (!canApprove) return;
    if (largeKey && confirmedLarge !== largeKey) setConfirming(true);
    else void approve();
  }

  async function approve() {
    if (!canApprove || !preview || !expected || busy.current) return;
    setConfirming(false);
    if (largeKey) setConfirmedLarge(largeKey);
    busy.current = true;
    setSending(true);
    notify(undefined);
    const body: CompletionResolveRequest = { ...input, action: 'approve', completionStep: 'all', cardVersion: preview.cardVersion,
      customerVersion: preview.customerVersion, expectedDeduction: expected };
    try {
      const result = await api.resolve(card.id, body, retryKey.keyFor(JSON.stringify([card.id, body])));
      retryKey.settle();
      const morning = smsQuietHoursMorning(Date.now());
      if (result.outcome === 'needs_input') report({ alert: true, text: '같은 번호의 고객이 있어요. 전화번호를 다시 확인해 주세요.' });
      else if (result.outcome === 'failed') report({ alert: true, text: '예약이 바뀌어 처리하지 못했어요.' }, true);
      else {
      // 수락 뒤 차감 결과(수단·남은 횟수·잔액)를 함께 알린다(12/21 사용자 QA). 보완 카드 응답(follow_up)에는 차감이 없어 문자 안내만 둔다.
      const done = result.outcome === 'resolved' ? `예약을 완료했어요 · ${settledText(result.deduction, wallet?.passes)}.` : '예약을 완료했어요.';
      report({ text: result.message.status === 'needs_input'
        ? `${done} 문자를 보내려면 빠진 정보를 채워 주세요.`
        : result.message.status === 'skipped' ? `${done} 문자는 보내지 않았어요.`
        // M8-R9·D-139·D-152: 밤에 수락해 새로 대기 등록된 사후 문자는 다음 08:00에 나간다 — 수락 직후 안내만 바꾼다(자정 전 "내일", 자정 뒤 "오늘").
        // shortcut: 응답에 발송 예정 시각이 없어 기기 시계로 판정한다(21:00·08:00 앞뒤로 시계 오차만큼 어긋날 수 있다). 정확해야 하면 수락 응답에 예정 시각을 싣는다.
        : result.message.status === 'queued' && morning ? `${done} ${morning} 오전 8:00에 사후 문자를 보내요.`
        : `${done} 사후 문자를 보낼 준비를 했어요.` }, true);
      }
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) retryKey.settle();
      if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') report({ alert: true, text: versionMessage }, true);
      else if (error instanceof HttpError && error.code === 'COMPLETION_PREVIEW_REQUIRED') {
        notify({ alert: true, text: '차감안이 바뀌었어요. 새 차감안과 문자를 확인한 뒤 다시 수락해 주세요.' });
        refresh((value) => value + 1);
      } else notify({ alert: true, text: '수락 결과를 확인하지 못했어요. 다시 시도해 주세요.' });
    } finally { busy.current = false; setSending(false); }
  }

  return (
    <aside ref={panel} tabIndex={-1} aria-label="완료 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <Badge.Root tone="brand" variant="weak" size="large"><Badge.Label className="text-sm">종료 5분 전 자동 준비</Badge.Label></Badge.Root>
        {/* 승인 전 카드라 '관리 완료'로 읽히지 않게 — 수락하면 바뀐다는 뜻으로 쓴다(QA#17). */}
        <p className="text-sm text-ink-soft">{[date.format(new Date(card.appointmentStartAt)), card.menuName, '수락하면 관리 완료'].filter(Boolean).join(' · ')}</p>
        <fieldset disabled={sending} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextBox label="고객 이름" value={name ?? card.customerName} onChange={setName} />
            <TextBox label="전화번호" type="tel" value={phone ?? (savedPhone ? formatPhone(savedPhone) : '')} onChange={setPhone} />
          </div>
          {phoneState.status === 'error' && <p role="status" className="text-sm text-ink-soft">저장된 전화번호를 불러오지 못했어요.</p>}
          {phone !== undefined && !phone.trim() && savedPhone && <p className="text-sm text-ink-soft">비워 두면 저장된 번호를 그대로 써요.</p>}
          <section className="border-t border-line pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-bold">지갑 차감</h3>
              {!choosing && <ActionButton type="button" variant="ghost" size="small" aria-expanded={editing} onClick={() => setEditing((open) => !open)}>{editing ? '접기' : '변경'}</ActionButton>}
            </div>
            {walletState.status === 'error' && <p role="status" className="text-sm text-ink-soft">지갑을 불러오지 못했어요.</p>}
            <p className="mt-1 text-sm">{!quantityValid ? '차감 수량을 적어 주세요.' : plan?.needsChoice ? '차감 방법을 골라 주세요.' : plan ? deductionText(plan) : deductionText(card.deduction)}</p>
            {skipReason && <p className="mt-1 text-sm text-ink-soft">{skipReason}</p>}
            {(editing || choosing) && (
              // 시안: [변경] → 수단 드롭다운(잔액 표시) + 오른쪽 수량 칸. 처음 값은 추천 차감안.
              <div className="mt-3">
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_7rem]">
                  <Select.Root value={selectedSource ? [selectedSource] : []} onValueChange={(next) => next[0] && pickSource(next[0])}>
                    <Select.Trigger aria-label="차감 방법" className={fieldButton}>
                      {selectedSource ? <Select.Value>{sourceLabel(selectedSource)}</Select.Value>
                        : <Select.Placeholder className="text-ink-soft">차감 방법을 골라 주세요</Select.Placeholder>}
                      <ChevronDown aria-hidden size={20} className="shrink-0 text-ink-soft" />
                    </Select.Trigger>
                    <Select.Positioner>
                      <Select.Content>
                        {sources.map((source) => (
                          <Select.Item key={source} value={source}>
                            <Select.ItemLabel>{sourceLabel(source)}</Select.ItemLabel>
                            <Select.ItemIndicator selected={<Check />} />
                          </Select.Item>
                        ))}
                      </Select.Content>
                    </Select.Positioner>
                  </Select.Root>
                  {selectedSource && selectedSource !== 'skipped' && (
                    <label className={cn(fieldButton, 'gap-1')}>
                      <input aria-label={selectedSource === 'prepaid' ? '차감 금액' : '차감 횟수'} inputMode="numeric" value={quantity}
                        onChange={(event) => {
                          const next = event.target.value.replace(/[^0-9]/gu, '');
                          // 명세: 수치 0은 차감 생략(일반 방문 문자)으로 바꾼다.
                          if (/^0+$/u.test(next)) { pickSource('skipped'); return; }
                          // 추천 차감안의 수량만 고쳐도 그 수단으로 직접 지정한 것으로 보낸다.
                          if (!method && selectedSource) pickSource(selectedSource, next); else setQuantity(next);
                        }}
                        className="w-full min-w-0 bg-transparent text-right outline-none" />
                      <span className="shrink-0 text-ink-soft">{selectedSource === 'prepaid' ? '원' : '회'}</span>
                    </label>
                  )}
                </div>
                {!quantityValid && <p className="mt-1 text-sm text-critical-text">수량을 적어 주세요. 0을 적으면 차감하지 않아요.</p>}
              </div>
            )}
          </section>
        </fieldset>
        <section className="border-t border-line pt-4" aria-label="사후 문자 미리 보기">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-bold">사후 문자 미리 보기</h3>
            {quantityValid && preview?.messageType && <span className="text-sm tabular-nums text-brand-text">{preview.byteLength}바이트 · {preview.messageType === 'LMS' ? '장문' : '단문'}</span>}
          </div>
          {state.status === 'error' ? <ErrorState title="문자를 불러오지 못했어요" onRetry={reload} />
            : current?.changed ? <ErrorState title={versionMessage} description="새로 불러온 뒤 다시 확인해 주세요." onRetry={() => report({ alert: true, text: versionMessage }, true)} />
            : !quantityValid ? <p className="mt-2 text-sm text-ink-soft">차감 수량을 적으면 문자를 다시 보여 드려요.</p>
            : !preview ? <p role="status" className="mt-2 text-sm">미리 보기를 불러오는 중이에요.</p>
            : <p className="mt-2 whitespace-pre-wrap rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm leading-relaxed">{preview.renderedPreview || '지금은 문자 내용을 볼 수 없어요.'}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {quantityValid && preview?.warnings.map(({ code, projectedBalance }) => <Badge.Root key={code} tone={code === 'INSUFFICIENT_BALANCE' ? 'critical' : 'warning'} variant="weak" size="large">
              <Badge.Label className="text-sm">{warningText[code] ?? '문자 내용을 확인해 주세요'}{projectedBalance !== undefined && ` · 차감 후 ${projectedBalance.toLocaleString('ko-KR')}${unit}`}</Badge.Label>
            </Badge.Root>)}
            {preview?.missingVariables.map((field) => <span key={field} className="text-sm text-critical-text">{field}을 채워 주세요.</span>)}
          </div>
        </section>
        {notice && <p role={notice.alert ? 'alert' : 'status'} className="text-sm text-critical-text">{notice.text}</p>}
        <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" loading={sending} disabled={!canApprove} onClick={requestApprove}>수락</ActionButton>
        {/* 상세를 연 때의 버전으로 치운다 — 그사이 바뀌었으면 서버가 409로 알려 목록을 다시 불러온다. */}
        {!sending && <ActionButton variant="ghost" size="medium" className="w-full" onClick={() => onDismiss(card)}>치우기</ActionButton>}
        <AlertDialog.Root open={confirming} onOpenChange={setConfirming}>
          <AlertDialog.Backdrop />
          <AlertDialog.Positioner>
            <AlertDialog.Content>
              <AlertDialog.Header>
                <ConfirmTitle>{plan && `${plan.quantity.toLocaleString('ko-KR')}${unit}`} 차감이 맞나요?</ConfirmTitle>
                <AlertDialog.Description>평소보다 아주 큰 값이에요. 맞으면 그대로 수락해 주세요.</AlertDialog.Description>
              </AlertDialog.Header>
              <AlertDialog.Footer className="gap-[5px]">
                <AlertDialog.Action asChild>
                  <ActionButton variant="neutralWeak" size="large" flexGrow={1}>고치기</ActionButton>
                </AlertDialog.Action>
                <ActionButton variant="brandSolid" size="large" flexGrow={1} onClick={() => void approve()}>수락</ActionButton>
              </AlertDialog.Footer>
            </AlertDialog.Content>
          </AlertDialog.Positioner>
        </AlertDialog.Root>
      </div>
    </aside>
  );
}

function TextBox({ label, value, onChange, error, ...input }: {
  label: string; value: string; onChange: (value: string) => void; error?: string;
  type?: string; inputMode?: 'numeric';
}) {
  return (
    <Field.Root invalid={!!error}>
      <Field.Header><Field.Label>{label}</Field.Label></Field.Header>
      <TextField.Root size="large"><TextField.Input {...input} value={value} onChange={(event) => onChange(event.target.value)} /></TextField.Root>
      {error && <Field.Footer><Field.ErrorMessage>{error}</Field.ErrorMessage></Field.Footer>}
    </Field.Root>
  );
}
