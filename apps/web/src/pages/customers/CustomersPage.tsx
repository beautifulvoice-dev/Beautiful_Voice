// 고객 목록·검색 (W5, BEA-172). 디자인(11/20 인계 w5.png): 제목 + 고객 수, "+ 고객"(등록 시트), SEED 검색 칸,
// rev.3.1(설계 2026-11-29 L1~L4): 768px 이상은 왼쪽 목록 | 오른쪽 칸(고객 상세 또는 안내), 폰은 목록 → 상세로 넘어감.
// 줄은 시안대로 이름 · 번호 한 줄(같은 이름이면 "동명 n", 번호 없으면 "연락처 미등록"), 고른 고객은 연보라 표면(D-2).
// 검색어(고객 이름·전화번호)는 주소에 넣지 않는다 — 복사·공유되는 URL에 개인정보가 남지 않게.
// 대신 라우터 기록 상태(location.state)에 둬서 고객 카드에서 뒤로 오면 검색이 유지된다.
// 거르기 칩 `보이는 고객 · 숨긴 고객`(정본 M6-R9 "숨김", 기본 보이는 고객, BEA-173): 서버 active 거르기로 그 상태 고객만 받는다.
// 쪽 나누기: 처음 50명, 다음 쪽이 있으면 목록 아래 [더 보기]. 검색어·거르기를 바꾸면 첫 쪽부터 다시 읽는다.
// ASSUMPTION: 디자인의 "마지막 방문"·잔액·장부 옮기기 카드는 아직 데이터(계약 목록에 마지막 방문 없음, 지갑 M2, 장부 M4)가 없어 넣지 않는다.
import type { CustomerPage } from '@/features/customers/api';
import type { Customer } from '@/features/customers/model';
import { ActionButton, Chip, RadioGroupItemHiddenInput, ResponsiveDialog, SearchInput } from '@seed-design/react';
import { useCallback, useState } from 'react';
import { Link, Outlet, useLocation, useMatch, useNavigate, useParams } from 'react-router';
import { PhoneShopName } from '@/components/layout/PhoneShopName';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { useCustomerApi } from '@/features/customers/api';
import { formatPhone } from '@/features/customers/model';
import { useLoad } from '@/lib/useLoad';
import { CustomerForm } from './CustomerFormPage';
import { DialogHeader } from '@/components/DialogHeader';

type Show = 'active' | 'inactive';
const PAGE_SIZE = 50;
/** 첫 쪽(base)에 이어 더 본 고객. base가 바뀌면(검색어·거르기·다시 불러오기) 버린다 — 늦게 온 응답이 새 목록에 섞이지 않게. */
type More = { base: CustomerPage; items: Customer[]; nextCursor: string | null; loading: boolean; failed: boolean };

export function CustomersPage() {
  const api = useCustomerApi();
  const location = useLocation();
  const navigate = useNavigate();
  const listState = (location.state as { q?: string; show?: Show } | null) ?? {};
  const q = listState.q ?? '';
  const show: Show = listState.show ?? 'active';
  const load = useCallback(() => api.listPage(q, { active: show === 'active', limit: PAGE_SIZE }), [api, q, show]);
  const { state, reload } = useLoad(load);
  const [more, setMore] = useState<More | null>(null);
  const first = state.status === 'ok' ? state.data : null;
  const extra = first && more?.base === first ? more : null;
  const customers = first ? [...first.items, ...(extra?.items ?? [])] : [];
  const nextCursor = extra ? extra.nextCursor : (first?.nextCursor ?? null);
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
  const setQ = (v: string) => keep({ q: v });
  // 디자인(W5 "+ 고객: 시트"): /customers/new 는 목록 위에 등록 시트를 연다. 닫으면 목록(검색어 유지).
  // 라우터 매칭으로 판단한다 — `/customers/new/`(끝 슬래시)로 바로 들어와도 시트가 열리게(#79 리뷰).
  const adding = useMatch('/customers/new') !== null;
  // 오른쪽 칸에 연 고객(/customers/:id). 폰에서는 상세만 보이도록 목록을 숨긴다(CSS만 — 칸이 다시 그려지지 않게).
  const { id: openId } = useParams();
  // 등록 저장 중에는 창을 닫지 않는다 — 응답 전에 닫으면 저장됐는지 모른 채 입력이 사라진다(휴무·메뉴·담당자 창과 같은 규칙, #159 리뷰).
  const [addSaving, setAddSaving] = useState(false);
  const closeAdd = () => {
    if (addSaving) return;
    navigate('/customers', { replace: true, state: location.state });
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
          {state.status === 'ok' && (
            <p className="text-sm text-ink-soft">
              {q ? `찾은 고객 ${count}` : `${show === 'inactive' ? '숨긴 고객' : '고객'} ${count}`}
            </p>
          )}
        </div>
        {addButton}
      </div>

      <SearchInput.Root value={q} onValueChange={setQ}>
        <SearchInput.Input type="search" aria-label="고객 검색" placeholder="이름이나 전화번호" />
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

      {state.status === 'loading' && <p className="py-8 text-center text-sm text-ink-soft">불러오는 중…</p>}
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
      {state.status === 'ok' && customers.length > 0 && <CustomerRows customers={customers} openId={openId} />}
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

      <ResponsiveDialog.Root open={adding} onOpenChange={(open) => !open && closeAdd()}>
        <ResponsiveDialog.Positioner>
          <ResponsiveDialog.Backdrop />
          <ResponsiveDialog.Content>
            <DialogHeader title="고객 등록" onClose={closeAdd} disabled={addSaving} />
            {/* 열 때마다 새로 만든다 — 지난번 입력이 남지 않게(#61 리뷰). 저장하면 그 고객 상세로 간다. Body·Footer는 폼이 그린다. */}
            {adding && <CustomerForm initial={null} onCancel={closeAdd} inDialog onSavingChange={setAddSaving} />}
          </ResponsiveDialog.Content>
        </ResponsiveDialog.Positioner>
      </ResponsiveDialog.Root>
      {/* 오른쪽 칸: 고른 고객 상세, 아니면 안내(L2). 폰에서는 고객을 연 때만 보인다. */}
      <div data-testid="customer-pane" className={`min-w-0 md:flex-1 ${openId ? '' : 'hidden md:block'}`}>
        {openId ? <Outlet /> : <div className="md:p-6"><EmptyState title="왼쪽에서 고객을 골라 주세요" /></div>}
      </div>
    </div>
  );
}

function CustomerRows({ customers, openId }: { customers: Customer[]; openId?: string }) {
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
            className={`flex items-baseline gap-2 px-2 py-3 hover:bg-neutral-weak ${c.id === openId ? 'bg-brand-weak' : ''}`}
          >
            <span className="shrink-0 text-base font-semibold text-ink">{c.name}</span>
            {(sameName.get(c.name) ?? 0) > 1 && <span className="shrink-0 text-sm text-ink-soft">동명 {sameName.get(c.name)}</span>}
            <span className="truncate text-sm text-ink-soft tabular-nums">{c.phone ? formatPhone(c.phone) : '연락처 미등록'}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
