// F3 고객 등록·수정 창 rev.3.1(BEA-227 ⑤, 설계 2026-11-29 F3·F4): 같은 번호 안내·복구, 등록 특이사항 = 첫 기록, 거주지 = neighborhood.
// 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider, CustomerConflictError, type CustomerApi } from '@/features/customers/api';
import { routes } from '@/routes';

function renderAt(path: string, api: CustomerApi) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={api}>
        <RouterProvider router={router} />
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const seed = () => ({
  customers: [
    { id: 'c1', name: '합성 하나', phone: '01000000001', memo: null, neighborhood: '합성동', version: 1, active: true },
    { id: 'c2', name: '합성 숨김', phone: '01000000002', memo: null, version: 1, active: false },
    { id: 'c3', name: '합성 셋', phone: '01000000003', memo: null, version: 1, active: true },
  ],
  visits: { c1: [{ id: 'v1', startsAt: '2026-11-20T02:00:00Z', menu: '합성 관리', status: 'completed' as const }] },
});

async function typePhone(phone: string) {
  const input = await screen.findByLabelText('전화번호');
  await userEvent.clear(input);
  await userEvent.type(input, phone);
  await userEvent.click(screen.getByRole('button', { name: '저장' }));
  await screen.findByText('이미 등록된 번호예요.');
}

describe('고객 수정 — 같은 번호면 그 고객과 합치기(정본 M6-R10·ST-M6-19)', () => {
  it('[이 고객과 합치기] → 되돌릴 수 없다는 확인 → 합치면 남는 고객 화면으로, 고치던 고객은 숨김', async () => {
    const api = createMemoryCustomerApi(seed());
    const router = renderAt('/customers/c1/edit', api);
    await typePhone('01000000003');
    await userEvent.click(screen.getByRole('button', { name: '이 고객과 합치기' }));
    const dialog = await screen.findByRole('alertdialog', { name: '합성 셋(010-0000-0003) 고객과 합칠까요?' });
    expect(dialog).toHaveTextContent('합성 하나 님의 예약·기록·지갑·문자를 합성 셋 님에게 옮기고, 합성 하나 님은 숨겨요.');
    expect(dialog).toHaveTextContent('되돌릴 수 없어요.');
    await userEvent.click(within(dialog).getByRole('button', { name: '합치기' }));
    expect(await screen.findByRole('heading', { level: 1, name: '합성 셋' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/customers/c3');
    expect((await api.get('c1'))?.active).toBe(false);
    expect((await api.listVisits('c3', 'past')).items.map((v) => v.id)).toEqual(['v1']);
  });

  it('숨긴 고객 번호여도 합칠 수 있다(합치면 되살아난다) — [복구하고 보기]와 함께 보인다', async () => {
    renderAt('/customers/c1/edit', createMemoryCustomerApi(seed()));
    await typePhone('01000000002');
    expect(screen.getByRole('button', { name: '복구하고 보기' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '이 고객과 합치기' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '이 고객과 합치기' }));
    const dialog = await screen.findByRole('alertdialog', { name: '합성 숨김(010-0000-0002) 고객과 합칠까요?' });
    expect(dialog).toHaveTextContent('숨겨 둔 합성 숨김 님은 다시 보이게 돼요.');
  });

  it('보이는 고객과 합칠 때는 "다시 보이게 돼요" 안내가 없다', async () => {
    renderAt('/customers/c1/edit', createMemoryCustomerApi(seed()));
    await typePhone('01000000003');
    await userEvent.click(screen.getByRole('button', { name: '이 고객과 합치기' }));
    expect(await screen.findByRole('alertdialog')).not.toHaveTextContent('다시 보이게 돼요');
  });

  it('남을 고객을 불러오지 못하면 저장 실패가 아니라 불러오기 실패로 알린다', async () => {
    const memory = createMemoryCustomerApi(seed());
    // 고치는 고객(c1) 읽기는 그대로, 합칠 고객(c3) 읽기만 실패
    const api: CustomerApi = { ...memory, get: async (id) => { if (id === 'c3') throw new Error('offline'); return memory.get(id); } };
    renderAt('/customers/c1/edit', api);
    await typePhone('01000000003');
    await userEvent.click(screen.getByRole('button', { name: '이 고객과 합치기' }));
    expect(await screen.findByText('합칠 고객을 불러오지 못했어요. 다시 시도해 주세요.')).toBeInTheDocument();
    expect(screen.queryByText(/저장하지 못했어요/)).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('그사이 어느 쪽이든 바뀌었으면 합치지 않고 창 안에 알린다', async () => {
    const memory = createMemoryCustomerApi(seed());
    const api: CustomerApi = { ...memory, merge: async () => { throw new CustomerConflictError(); } };
    renderAt('/customers/c1/edit', api);
    await typePhone('01000000003');
    await userEvent.click(screen.getByRole('button', { name: '이 고객과 합치기' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '합치기' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('그사이 고객 정보가 바뀌었어요. 화면을 새로 불러온 뒤 다시 시도해 주세요.');
    expect((await memory.get('c1'))?.active).toBe(true);
  });

  it('새 고객 등록에서는 합칠 고객이 없어 [이 고객과 합치기]가 없다', async () => {
    renderAt('/customers/new', createMemoryCustomerApi(seed()));
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '합성 새 손님');
    await typePhone('01000000003');
    expect(screen.queryByRole('button', { name: '이 고객과 합치기' })).toBeNull();
  });
});

describe('고객 등록 — 같은 번호(409 PHONE_IN_USE)', () => {
  it('같은 번호면 전화번호 칸 아래에 안내와 [그 고객 보기], 입력은 그대로', async () => {
    const router = renderAt('/customers/new', createMemoryCustomerApi(seed()));
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '합성 새손님');
    await userEvent.type(screen.getByLabelText('전화번호'), '010-0000-0001');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByText('이미 등록된 번호예요.')).toBeInTheDocument();
    expect(screen.getByLabelText('전화번호')).toHaveValue('010-0000-0001');
    expect(screen.getByLabelText('전화번호')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(screen.getByRole('link', { name: '그 고객 보기' }));
    expect(router.state.location.pathname).toBe('/customers/c1');
  });

  it('숨김 고객 번호면 [복구하고 보기] — 복구한 뒤 그 고객 상세로', async () => {
    const api = createMemoryCustomerApi(seed());
    const router = renderAt('/customers/new', api);
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '합성 새손님');
    await userEvent.type(screen.getByLabelText('전화번호'), '01000000002');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await userEvent.click(await screen.findByRole('button', { name: '복구하고 보기' }));
    await screen.findByRole('heading', { level: 1, name: '합성 숨김' });
    expect(router.state.location.pathname).toBe('/customers/c2');
    expect((await api.get('c2'))?.active).toBe(true);
  });

  it('번호를 고치면 안내가 사라진다', async () => {
    renderAt('/customers/new', createMemoryCustomerApi(seed()));
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '합성 새손님');
    await userEvent.type(screen.getByLabelText('전화번호'), '01000000001');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByText('이미 등록된 번호예요.');
    await userEvent.type(screen.getByLabelText('전화번호'), '9');
    expect(screen.queryByText('이미 등록된 번호예요.')).not.toBeInTheDocument();
  });
});

describe('고객 등록·수정 — 첫 기록·거주지', () => {
  it('등록 창 특이사항은 firstNote(첫 기록)로, 거주지는 neighborhood로 보낸다', async () => {
    const base = createMemoryCustomerApi(seed());
    const sent: unknown[] = [];
    const api: CustomerApi = { ...base, create: (input, o) => (sent.push(input), base.create(input, o)) };
    renderAt('/customers/new', api);
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '합성 첫기록');
    await userEvent.type(screen.getByLabelText('거주지'), '가상동');
    await userEvent.type(screen.getByLabelText('특이사항'), '첫 방문');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('heading', { level: 1, name: '합성 첫기록' });
    expect(sent[0]).toMatchObject({ name: '합성 첫기록', neighborhood: '가상동', firstNote: '첫 방문' });
    expect(sent[0]).not.toHaveProperty('memo');
    expect(sent[0]).not.toHaveProperty('address');
  });

  it('수정 창에는 특이사항 칸이 없고, 거주지는 neighborhood로 채워 고친다', async () => {
    const base = createMemoryCustomerApi(seed());
    const patches: unknown[] = [];
    const api: CustomerApi = { ...base, update: (id, patch, o) => (patches.push(patch), base.update(id, patch, o)) };
    renderAt('/customers/c1/edit', api);
    const area = await screen.findByLabelText('거주지');
    expect(area).toHaveValue('합성동');
    expect(screen.queryByLabelText('특이사항')).not.toBeInTheDocument();
    await userEvent.clear(area);
    await userEvent.type(area, '가상동');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('heading', { level: 1, name: '합성 하나' });
    expect(patches[0]).toMatchObject({ neighborhood: '가상동' });
    expect(patches[0]).not.toHaveProperty('memo');
    expect(patches[0]).not.toHaveProperty('address');
  });

  it('수정에서 다른 고객 번호로 바꾸면 같은 안내', async () => {
    renderAt('/customers/c1/edit', createMemoryCustomerApi(seed()));
    const phone = await screen.findByLabelText('전화번호');
    await userEvent.clear(phone);
    await userEvent.type(phone, '01000000002');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByText('이미 등록된 번호예요.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '복구하고 보기' })).toBeInTheDocument();
  });
});
