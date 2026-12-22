// 고객 목록·검색 (W5, BEA-172). 디자인(11/20 인계 w5.png): 제목 + 고객 수, "+ 고객"(등록 시트), SEED 검색 칸,
// rev.3.1(설계 2026-11-29 L1~L4): 768px 이상은 왼쪽 목록 | 오른쪽 칸(고객 상세 또는 안내), 폰은 목록 → 상세로 넘어감.
// 줄은 시안대로 이름 · 번호(같은 이름이면 "동명 n", 번호 없으면 "연락처 미등록"), 고른 고객은 연보라 표면(D-2).
// 줄 오른쪽에 대표 횟수권 남은 횟수 · 선불 잔액(디자인 목록 줄). 목록 응답에 함께 오므로 줄마다 요청하지 않는다.
// 잔액이 0이면 비우고, 음수면 빨간 글자(M6-R14 마이너스 잔액 경고). 대표 횟수권이 없으면 비운다.
// 상세 지갑에서 저장하면 지갑 칸이 요약을 다시 읽는다 — 그 응답으로 목록 줄도 바꾼다(추가 요청 없음, 더 본 쪽도 그대로).
// 등록 시트·상세에서 고객을 만들거나 숨기기·되살리기하면 목록 첫 쪽을 다시 읽는다(카본 QA-03). 읽는 동안 앞 목록은 그대로.
// 요약 칸은 목록 너비의 절반까지만, 긴 횟수권 이름은 말줄임 — 고객 이름·번호가 밀려나지 않게.
// 검색(정본 M6-R11): 이름·초성·번호 뒷자리·동네를 서버가 순위대로 찾는다. 동네로만 맞은 줄은 "· 동네"를 덧붙인다(설계 D6).
// 검색창(카본 QA-01): 입력값은 화면 상태로 두고, 한글을 조합하는 동안은 찾지 않으며, 입력이 SEARCH_DELAY_MS 멈추면 찾는다.
// 다시 찾는 동안에는 앞 목록을 그대로 두고 "찾는 중…"만 보인다(목록이 접혔다 펴지며 흔들리지 않게).
// 검색어(고객 이름·전화번호)는 주소에 넣지 않는다 — 복사·공유되는 URL에 개인정보가 남지 않게.
// 대신 라우터 기록 상태(location.state)에 둬서 고객 카드에서 뒤로 오면 검색이 유지된다.
// 거르기 칩 `보이는 고객 · 숨긴 고객`(정본 M6-R9 "숨김", 기본 보이는 고객, BEA-173): 서버 active 거르기로 그 상태 고객만 받는다.
// 쪽 나누기: 처음 50명, 다음 쪽이 있으면 목록 아래 [더 보기]. 검색어·거르기를 바꾸면 첫 쪽부터 다시 읽는다.
// ASSUMPTION: 디자인의 "마지막 방문"·장부 옮기기 카드는 아직 데이터(계약 목록에 마지막 방문 없음, 장부 M4)가 없어 넣지 않는다.
import type { CustomerPage } from '@/features/customers/api';
import type { CustomerListItem } from '@/features/customers/model';
import { ActionButton, Chip, RadioGroupItemHiddenInput, ResponsiveDialog, SearchInput } from '@seed-design/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useMatch, useNavigate, useParams } from 'react-router';
import { PhoneShopName } from '@/components/layout/PhoneShopName';
import { EmptyState, ErrorState, LoadingState, StaleNote } from '@/components/states/DataState';
import { CustomerApiProvider, useCustomerApi } from '@/features/customers/api';
import { formatPhone, foundByNeighborhood } from '@/features/customers/model';
import { WalletApiProvider, useWalletApi } from '@/features/wallet/api';
import { formatValue, type WalletSummary as WalletSummaryData } from '@/features/wallet/model';
import { useLoad } from '@/lib/useLoad';
import { CustomerForm } from './CustomerFormPage';
import { DialogHeader } from '@/components/DialogHeader';
import { UnsavedChangesDialog } from '@/components/UnsavedChangesDialog';

type Show = 'active' | 'inactive';
const PAGE_SIZE = 50;
/** 입력이 이만큼 멈추면 찾는다(카본 QA-01 권고 250~300ms). */
export const SEARCH_DELAY_MS = 250;
/** 첫 쪽(base)에 이어 더 본 고객. base가 바뀌면(검색어·거르기·다시 불러오기) 버린다 — 늦게 온 응답이 새 목록에 섞이지 않게. */
type More = { base: CustomerPage; items: CustomerListItem[]; nextCursor: string | null; loading: boolean; failed: boolean };

export function CustomersPage() {
  const api = useCustomerApi();
  const location = useLocation();
  const navigate = useNavigate();
  const listState = (location.state as { q?: string; show?: Show } | null) ?? {};
  const q = listState.q ?? '';
  const show: Show = listState.show ?? 'active';
  const load = useCallback(() => api.listPage(q, { active: show === 'active', limit: PAGE_SIZE }), [api, q, show]);
  // 이미 본 목록은 기억했다가 먼저 보이고 뒤에서 새로 읽는다(readCache — 쓰기 뒤엔 버린다).
  const { state, reload } = useLoad(load, false, `customers:list:${show}:${q}`);
  // 검색창 글자는 화면 상태 — 주소 상태(q)는 입력이 멈춘 뒤에만 바꾼다. 뒤로 가기 등으로 q가 바뀌면 따라간다.
  // 조합(IME) 중인지는 보지 않는다: 맥 크롬·안드로이드 한글 자판은 마지막 글자를 다음 키까지 조합 중으로 두어,
  // 조합이 끝나길 기다리면 "김민지"를 치고 멈춰도 찾지 않는다(#267 리뷰). 글자가 화면 상태라 주소를 바꿔도 조합은 깨지지 않는다.
  const [text, setText] = useState(q);
  const [shownQ, setShownQ] = useState(q);
  if (q !== shownQ) {
    setShownQ(q);
    setText(q);
  }
  useEffect(() => {
    if (text === q) return;
    const timer = setTimeout(() => {
      navigate(location.pathname, { replace: true, state: text || show === 'inactive' ? { q: text, show } : null });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, q, show, navigate, location.pathname]);
  // 다시 읽는 동안 앞 쪽을 그대로 보인다.
  const [lastFirst, setLastFirst] = useState<CustomerPage | null>(null);
  // 지갑 칸이 읽은 요약(고객 id별). 목록을 새로 받으면 그 값이 더 새것이라 비운다.
  const [walletNow, setWalletNow] = useState<Record<string, WalletLine>>({});
  if (state.status === 'ok' && state.data !== lastFirst) {
    setLastFirst(state.data);
    setWalletNow({});
  }
  const baseWallet = useWalletApi();
  const wallet = useMemo(() => ({
    ...baseWallet,
    async summary(customerId: string) {
      const summary = await baseWallet.summary(customerId);
      setWalletNow((now) => ({ ...now, [customerId]: walletLineOf(summary) }));
      return summary;
    },
  }), [baseWallet]);
  // 등록 시트와 오른쪽 상세에 넘기는 고객 API — 쓰기가 끝나면 목록을 다시 읽는다. 정보 고치기는 다른 화면이라 돌아오면 목록을 새로 읽는다.
  const customerApi = useMemo(() => ({
    ...api,
    async create(...args: Parameters<typeof api.create>) { const c = await api.create(...args); reload(); return c; },
    async setActive(...args: Parameters<typeof api.setActive>) { const c = await api.setActive(...args); reload(); return c; },
  }), [api, reload]);
  const refreshing = state.status === 'loading' && lastFirst !== null;
  const [more, setMore] = useState<More | null>(null);
  const first = state.status === 'ok' ? state.data : refreshing ? lastFirst : null;
  const extra = first && more?.base === first ? more : null;
  const customers = first ? [...first.items, ...(extra?.items ?? [])].map((c) => (walletNow[c.id] ? { ...c, ...walletNow[c.id] } : c)) : [];
  // 다시 읽는 중엔 더 보기를 숨긴다 — 앞 목록의 커서를 새 검색어에 쓰지 않게.
  const nextCursor = refreshing ? null : extra ? extra.nextCursor : (first?.nextCursor ?? null);
  const loadMore = async () => {
    if (!first || !nextCursor || extra?.loading) return;
    const before = extra ?? { base: first, items: [], nextCursor, loading: false, failed: false };
    setMore({ ...before, loading: true, failed: false });
    try {
      const page = await api.listPage(q, { active: show === 'active', limit: PAGE_SIZE, cursor: nextCursor });
      setMore((m) => (m?.base === first ? { base: first, items: [...before.items, ...page.items], nextCursor: page.nextCursor, loading: false, failed: false } : m));
    } catch {
      setMore((m) => (m?.base === first ? { ...before, loading: false, failed: true } : m));
    }
  };
  // ASSUMPTION: 다음 쪽이 남았으면 고객 수 뒤에 "+"(정본에 목록 쪽수·전체 수 표시 규칙이 없다). 전체 수가 필요하면 서버 totalCount를 더한다.
  const count = `${customers.length}명${nextCursor ? '+' : ''}`;
  const keep = (next: { q?: string; show?: Show }) => {
    const merged = { q, show, ...next };
    navigate(location.pathname, { replace: true, state: merged.q || merged.show === 'inactive' ? merged : null });
  };
  // 디자인(W5 "+ 고객: 시트"): /customers/new 는 목록 위에 등록 시트를 연다. 닫으면 목록(검색어 유지).
  // 라우터 매칭으로 판단한다 — `/customers/new/`(끝 슬래시)로 바로 들어와도 시트가 열리게(#79 리뷰).
  const adding = useMatch('/customers/new') !== null;
  // 오른쪽 칸에 연 고객(/customers/:id). 폰에서는 상세만 보이도록 목록을 숨긴다(CSS만 — 칸이 다시 그려지지 않게).
  const { id: openId } = useParams();
  // 등록 저장 중에는 창을 닫지 않는다 — 응답 전에 닫으면 저장됐는지 모른 채 입력이 사라진다(휴무·메뉴·담당자 창과 같은 규칙, #159 리뷰).
  const [addSaving, setAddSaving] = useState(false);
  // 입력한 채 Esc·배경·X로 닫으면 먼저 묻는다(예약 창과 같은 확인 창, 12/22 리허설 F1).
  const [addDirty, setAddDirty] = useState(false);
  const [askingClose, setAskingClose] = useState(false);
  const lastAddInput = useRef<HTMLElement | null>(null);
  const leaveAdd = () => {
    setAskingClose(false);
    setAddDirty(false);
    navigate('/customers', { replace: true, state: location.state });
  };
  const closeAdd = () => {
    if (addSaving) return;
    if (addDirty) setAskingClose(true);
    else leaveAdd();
  };

  const addButton = (
    <ActionButton asChild variant="brandSolid" size="small">
      {/* 검색어(기록 상태)를 들고 가서, 시트를 닫으면 같은 검색 결과로 돌아온다. */}
      <Link to="/customers/new" state={location.state}>
        + 고객
      </Link>
    </ActionButton>
  );

  return (
    // 디자인 D-1: 웹은 목록과 상세를 흰 시트 하나(12px 곡률·1px 테두리)로 감싸고 가운데를 1px 선으로 나눈다.
    <div className="md:m-6 md:flex md:items-stretch md:overflow-hidden md:rounded-xl md:border md:border-line md:bg-surface">
    <div data-testid="customer-list-column" className={`flex flex-col gap-4 px-4 pt-6 md:w-72 md:shrink-0 md:border-r md:border-line md:p-4 lg:w-80 ${openId ? 'max-md:hidden' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-col">
          <PhoneShopName />
          <h1 className="text-lg font-bold text-ink">고객</h1>
          {refreshing && <p className="text-sm text-ink-soft">찾는 중…</p>}
          {state.status === 'ok' && <StaleNote refreshing={state.refreshing} failed={state.refreshFailed} onRetry={reload} />}
          {state.status === 'ok' && (
            <p className="text-sm text-ink-soft">
              {q ? `찾은 고객 ${count}` : `${show === 'inactive' ? '숨긴 고객' : '고객'} ${count}`}
            </p>
          )}
        </div>
        {addButton}
      </div>

      <SearchInput.Root value={text} onValueChange={setText}>
        <SearchInput.Input
          type="search"
          aria-label="고객 검색"
          placeholder="이름·초성·번호 뒷자리·동네"
        />
        <SearchInput.ClearButton aria-label="검색어 지우기" />
      </SearchInput.Root>

      <Chip.RadioRoot aria-label="고객 거르기" value={show} onValueChange={(v) => keep({ show: v as Show })} className="flex gap-2">
        <Chip.RadioItem value="active" variant="solid" size="medium">
          <RadioGroupItemHiddenInput />
          <Chip.Label>보이는 고객</Chip.Label>
        </Chip.RadioItem>
        <Chip.RadioItem value="inactive" variant="solid" size="medium">
          <RadioGroupItemHiddenInput />
          <Chip.Label>숨긴 고객</Chip.Label>
        </Chip.RadioItem>
      </Chip.RadioRoot>

      {state.status === 'loading' && !refreshing && <LoadingState />}
      {state.status === 'error' && <ErrorState onRetry={reload} />}
      {state.status === 'ok' &&
        customers.length === 0 &&
        (q ? (
          <EmptyState title="검색 결과가 없어요" description={`"${q}"와 맞는 고객이 없어요.`} />
        ) : show === 'inactive' ? (
          <EmptyState title="숨긴 고객이 없어요" />
        ) : (
          <EmptyState title="아직 고객이 없어요" description="직접 넣어 첫 고객을 등록해 보세요." action={addButton} />
        ))}
      {first && customers.length > 0 && <CustomerRows customers={customers} openId={openId} query={q} />}
      {extra?.failed ? (
        <p className="pb-4 text-center text-sm text-ink-soft">
          고객을 더 불러오지 못했어요.{' '}
          <button type="button" className="underline" onClick={loadMore}>
            다시 시도
          </button>
        </p>
      ) : (
        nextCursor && (
          <ActionButton variant="neutralWeak" size="medium" className="mb-4" loading={extra?.loading} onClick={loadMore}>
            더 보기
          </ActionButton>
        )
      )}
    </div>

      <CustomerApiProvider value={customerApi}>
      <ResponsiveDialog.Root open={adding} onOpenChange={(open) => !open && closeAdd()}>
        <ResponsiveDialog.Positioner>
          <ResponsiveDialog.Backdrop />
          <ResponsiveDialog.Content onFocusCapture={(event) => {
            // 폼 안의 칸만 기억한다 — 닫기(X)나 확인 창 버튼으로 덮으면 "계속 입력" 뒤 돌아갈 칸을 잃는다(#384 리뷰).
            if ((event.target as HTMLElement).closest('form')) lastAddInput.current = event.target as HTMLElement;
          }}>
            <DialogHeader title="고객 등록" onClose={closeAdd} disabled={addSaving} />
            {/* 열 때마다 새로 만든다 — 지난번 입력이 남지 않게(#61 리뷰). 저장하면 그 고객 상세로 간다. Body·Footer는 폼이 그린다. */}
            {adding && <CustomerForm initial={null} onCancel={closeAdd} inDialog onSavingChange={setAddSaving} onDirtyChange={setAddDirty} />}
            <UnsavedChangesDialog open={askingClose} leaving={false} returnFocus={lastAddInput} onKeep={() => setAskingClose(false)} onDiscard={leaveAdd} />
          </ResponsiveDialog.Content>
        </ResponsiveDialog.Positioner>
      </ResponsiveDialog.Root>
      {/* 오른쪽 칸: 고른 고객 상세, 아니면 안내(L2). 폰에서는 고객을 연 때만 보인다. */}
      <div data-testid="customer-pane" className={`min-w-0 md:flex-1 ${openId ? '' : 'hidden md:block'}`}>
        {openId ? <WalletApiProvider value={wallet}><Outlet /></WalletApiProvider> : <div className="md:p-6"><EmptyState title="왼쪽에서 고객을 골라 주세요" /></div>}
      </div>
      </CustomerApiProvider>
    </div>
  );
}

function CustomerRows({ customers, openId, query }: { customers: CustomerListItem[]; openId?: string; query: string }) {
  // 검색어·거르기(기록 상태)를 들고 가서, 다른 고객을 눌러도 목록이 그대로다.
  const location = useLocation();
  // 같은 이름 구별(결정 R22): 이름 옆 작은 글자 "동명 n" — 화면에 보이는 목록 안에서 센다.
  const sameName = new Map<string, number>();
  for (const c of customers) sameName.set(c.name, (sameName.get(c.name) ?? 0) + 1);

  return (
    <ul aria-label="고객 목록" className="flex flex-col divide-y divide-line">
      {customers.map((c) => (
        <li key={c.id}>
          <Link
            to={`/customers/${c.id}`}
            state={location.state}
            aria-current={c.id === openId ? 'page' : undefined}
            className={`flex items-center justify-between gap-3 px-2 py-3 hover:bg-neutral-weak ${c.id === openId ? 'bg-brand-weak' : ''}`}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-baseline gap-2">
                <span className="truncate text-base font-semibold text-ink">{c.name}</span>
                {(sameName.get(c.name) ?? 0) > 1 && <span className="shrink-0 text-sm text-ink-soft">동명 {sameName.get(c.name)}</span>}
              </span>
              <span className="flex min-w-0 gap-1 text-sm text-ink-soft">
                <span className="truncate tabular-nums">{c.phone ? formatPhone(c.phone) : '연락처 미등록'}</span>
                {foundByNeighborhood(c, query) && <span className="truncate">· {c.neighborhood}</span>}
              </span>
            </span>
            <WalletSummary customer={c} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** 줄 오른쪽 지갑 요약: 대표 횟수권 "윤곽관리 10회권 6회" · 선불 "320,000원"(음수는 빨강). 둘 다 없으면 그리지 않는다. */
function WalletSummary({ customer: c }: { customer: CustomerListItem }) {
  if (!c.primaryPass && c.prepaidBalance === 0) return null;
  return (
    <span className="flex max-w-[50%] min-w-0 flex-col items-end text-sm tabular-nums" aria-label="지갑 요약">
      {c.primaryPass && (
        <span className="flex max-w-full min-w-0 gap-1 font-semibold text-brand-text" title={c.primaryPass.name}>
          <span className="truncate">{c.primaryPass.name}</span>{' '}
          <span className="shrink-0">{formatValue('sessions', c.primaryPass.remainingSessions)}</span>
        </span>
      )}
      {c.prepaidBalance !== 0 && (
        <span className={`whitespace-nowrap ${c.prepaidBalance < 0 ? 'font-semibold text-critical-text' : 'text-ink-soft'}`}>
          {formatValue('amount', c.prepaidBalance)}
        </span>
      )}
    </span>
  );
}

type WalletLine = Pick<CustomerListItem, 'prepaidBalance' | 'primaryPass'>;
/** 지갑 요약(GET …/wallet) → 목록 줄 칸. 서버 목록과 같은 기준: 보이는 횟수권 중 대표 하나. */
function walletLineOf(summary: WalletSummaryData): WalletLine {
  const primary = summary.passes.find((p) => p.isPrimary);
  return { prepaidBalance: summary.prepaidBalance, primaryPass: primary ? { name: primary.name, remainingSessions: primary.remainingSessions } : null };
}
