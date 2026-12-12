// 대표 횟수권 바꾸기·횟수권 지우기(rev.3.1 §4.3.1·§4.3.2, ST-M6-28): 횟수권 내역 아래 버튼 → 확인 창 → 요약 다시 읽기. 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { createMemoryWalletApi, toWalletProblem, WalletApiProvider, type MemoryWalletSeed, type WalletApi } from '@/features/wallet/api';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { createHttp, HttpError } from '@/lib/http';
import { routes } from '@/routes';

const sessions = { customerId: 'c1', unitType: 'sessions', memo: null } as const;

/** 대표 A(남은 3회) · B(다 써서 0회, 거래 남음) · C(장부 0회 이관, 거래 없음). */
const seed = (): MemoryWalletSeed => ({
  passes: [
    { id: 'pa', customerId: 'c1', name: '합성 A 5회권', menuId: null, menuName: null, isPrimary: true, version: 1 },
    { id: 'pb', customerId: 'c1', name: '합성 B 2회권', menuId: null, menuName: null, isPrimary: false, version: 1 },
    { id: 'pc', customerId: 'c1', name: '합성 C 장부권', menuId: null, menuName: null, isPrimary: false, version: 1 },
  ],
  entries: [
    { ...sessions, passId: 'pa', label: 'payment', signedDelta: 5, createdAt: '2026-11-01T00:00:00Z' },
    { ...sessions, passId: 'pa', label: 'deduct', signedDelta: -2, createdAt: '2026-11-10T00:00:00Z' },
    { ...sessions, passId: 'pb', label: 'payment', signedDelta: 2, createdAt: '2026-11-02T00:00:00Z' },
    { ...sessions, passId: 'pb', label: 'deduct', signedDelta: -2, createdAt: '2026-11-12T00:00:00Z' },
  ],
});

async function renderWallet(wallet: WalletApi) {
  const customers = createMemoryCustomerApi({
    customers: [{ id: 'c1', name: '합성 하나', phone: '01000000001', memo: null, version: 1, active: true }],
    visits: {},
  });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={customers}>
        <WalletApiProvider value={wallet}>
          <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/customers/c1'] })} />
        </WalletApiProvider>
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  const region = await screen.findByRole('region', { name: '지갑' });
  const open = async (name: string) => {
    await userEvent.click(await within(region).findByRole('button', { name: new RegExp(`^${name} `, 'u') }));
    return within(region).findByRole('region', { name: `${name} 내역` });
  };
  const cards = () => within(region).getAllByRole('button', { name: /^합성 .+회$/u }).map((b) => [b.getAttribute('aria-label'), b.textContent?.includes('대표')]);
  return { region, open, cards };
}

describe('지갑 — 대표 횟수권 바꾸기', () => {
  it('대표가 아닌 횟수권 내역에서 [대표로 정하기] → 확인하면 version과 함께 보내고, 대표 표시와 순서가 바뀐다', async () => {
    const api = createMemoryWalletApi(seed());
    const patch = vi.spyOn(api, 'patchPass');
    const { region, open, cards } = await renderWallet(api);
    // 대표 횟수권에는 [대표로 정하기]가 없다.
    expect(within(await open('합성 A 5회권')).queryByRole('button', { name: /대표로 정하기/u })).toBeNull();

    await userEvent.click(within(await open('합성 B 2회권')).getByRole('button', { name: '합성 B 2회권 대표로 정하기' }));
    const dialog = await screen.findByRole('dialog', { name: '대표 횟수권 바꾸기' });
    expect(dialog).toHaveTextContent('합성 B 2회권 · 남은 0회');
    await userEvent.click(within(dialog).getByRole('button', { name: '대표로 정하기' }));
    expect(patch).toHaveBeenCalledWith('c1', 'pb', { version: 1, isPrimary: true }, { idempotencyKey: expect.any(String) });
    expect(await within(region).findByRole('status')).toHaveTextContent('대표 횟수권을 바꿨어요.');
    expect(cards()).toEqual([['합성 B 2회권 0회', true], ['합성 A 5회권 3회', false], ['합성 C 장부권 0회', false]]);
  });

  it('그사이 다른 곳에서 바뀌었으면(409) 다시 불러왔다고 알리고 같은 창에서 다시 보내지 않는다', async () => {
    const api = createMemoryWalletApi(seed());
    await api.patchPass('c1', 'pb', { version: 1, isPrimary: true }, { idempotencyKey: 'elsewhere' });
    const { open } = await renderWallet(api);
    // 화면이 읽은 뒤 다른 곳에서 C를 대표로 — 화면의 A는 이제 낡은 version이다.
    const history = await open('합성 A 5회권');
    await api.patchPass('c1', 'pa', { version: 2, isPrimary: true }, { idempotencyKey: 'elsewhere-2' });
    await userEvent.click(within(history).getByRole('button', { name: '합성 A 5회권 대표로 정하기' }));
    const dialog = await screen.findByRole('dialog', { name: '대표 횟수권 바꾸기' });
    await userEvent.click(within(dialog).getByRole('button', { name: '대표로 정하기' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서 지갑이 바뀌었어요');
    expect(within(dialog).getByRole('button', { name: '대표로 정하기' })).toBeDisabled();
  });
});

describe('지갑 — 횟수권 지우기', () => {
  it('거래가 하나도 없는 횟수권만 [횟수권 지우기]가 보이고, 지우면 요약에서 빠진다', async () => {
    const api = createMemoryWalletApi(seed());
    const patch = vi.spyOn(api, 'patchPass');
    const { region, open, cards } = await renderWallet(api);
    const history = await open('합성 C 장부권');
    await within(history).findByText('아직 내역이 없어요');
    await userEvent.click(within(history).getByRole('button', { name: '합성 C 장부권 횟수권 지우기' }));
    const dialog = await screen.findByRole('dialog', { name: '횟수권 지우기' });
    expect(dialog).toHaveTextContent('되살릴 수 없어요');
    await userEvent.click(within(dialog).getByRole('button', { name: '지우기' }));
    expect(patch).toHaveBeenCalledWith('c1', 'pc', { version: 1, active: false }, { idempotencyKey: expect.any(String) });
    expect(await within(region).findByRole('status')).toHaveTextContent('횟수권을 지웠어요.');
    expect(cards()).toEqual([['합성 A 5회권 3회', true], ['합성 B 2회권 0회', false]]);
    expect(within(region).queryByRole('region', { name: /내역$/u })).toBeNull();
  });

  it('다 써서 0회여도 거래가 남은 횟수권은 지우기 버튼 대신 이유를 보인다. 남은 횟수가 있으면 안내도 없다', async () => {
    const { open } = await renderWallet(createMemoryWalletApi(seed()));
    const used = await open('합성 B 2회권');
    expect(await within(used).findByText('거래가 남은 횟수권은 지울 수 없어요')).toBeInTheDocument();
    expect(within(used).queryByRole('button', { name: /횟수권 지우기/u })).toBeNull();
    const live = await open('합성 A 5회권');
    await within(live).findAllByRole('button', { name: /고치기$/u });
    expect(within(live).queryByText('거래가 남은 횟수권은 지울 수 없어요')).toBeNull();
  });

  it('대표를 지우면 남은 것 중 먼저 추가한 횟수권이 대표가 된다(가짜 저장소도 서버와 같은 규칙)', async () => {
    const api = createMemoryWalletApi({ ...seed(), entries: [] });
    const hidden = await api.patchPass('c1', 'pa', { version: 1, active: false }, { idempotencyKey: 'k1' });
    expect([hidden.isPrimary, hidden.version]).toEqual([false, 2]);
    expect((await api.summary('c1')).passes.map((p) => [p.id, p.isPrimary])).toEqual([['pb', true], ['pc', false]]);
    // 지운 횟수권은 다시 바꾸거나 거래를 남길 수 없다.
    await expect(api.patchPass('c1', 'pa', { version: 2, isPrimary: true }, { idempotencyKey: 'k2' })).rejects.toMatchObject({ status: 404 });
    await expect(api.record({ customerId: 'c1', unitType: 'sessions', passId: 'pa', label: 'payment', value: 1 }, { idempotencyKey: 'k3' }))
      .rejects.toMatchObject({ status: 422 });
  });

  it('서버가 PASS_IN_USE로 막으면 이유를 보이고 다시 읽는다. 못 찾으면 횟수권을 못 찾았다고 한다', () => {
    expect(toWalletProblem(new HttpError(409, 'PASS_IN_USE', {}))).toEqual({ message: '거래가 남은 횟수권은 지울 수 없어요.', reload: true });
    expect(toWalletProblem(new HttpError(404, 'NOT_FOUND', {}), '횟수권을').message).toBe('횟수권을 찾지 못했어요. 다시 불러왔으니 확인해 주세요.');
  });
});

describe('지갑 실제 API — 횟수권 바꾸기', () => {
  it('고객 지갑 아래 PATCH로 본문을 그대로 보내고, 공통 응답의 data.pass를 돌려준다', async () => {
    const pass = { id: 'p1', name: '합성 5회권', menuId: null, menuName: null, remainingSessions: 5, isPrimary: true, version: 2 };
    const sent: unknown[] = [];
    const http = createHttp(async (url, init) => {
      sent.push([init.method, url, (init.headers as Record<string, string>)['Idempotency-Key'], JSON.parse(init.body as string)]);
      return new Response(JSON.stringify({ success: true, data: { pass }, error: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    expect(await createHttpWalletApi(http).patchPass('c1', 'p1', { version: 1, isPrimary: true }, { idempotencyKey: 'k1' })).toEqual(pass);
    expect(sent).toEqual([['PATCH', '/api/customers/c1/wallet/passes/p1', 'k1', { version: 1, isPrimary: true }]]);
  });
});
