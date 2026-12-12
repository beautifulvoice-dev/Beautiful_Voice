// 고객 상세: 같은 화면 지갑에서 차감취소하면 지난 방문의 차감 줄도 다시 읽는다(#280 리뷰). 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider, type CustomerApi } from '@/features/customers/api';
import { createMemoryWalletApi, WalletApiProvider, type WalletApi } from '@/features/wallet/api';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('고객 상세 지난 방문 — 지갑 쓰기 뒤 다시 읽기 (#280 리뷰)', () => {
  it('지갑에서 완료 카드 차감을 취소하면 지난 방문이 "차감취소"로 바뀌고, 다가오는 예약은 다시 읽지 않는다', async () => {
    setTestWidth(1280);
    const base = createMemoryWalletApi({
      passes: [],
      entries: [
        { customerId: 'c1', unitType: 'amount', passId: null, label: 'payment', signedDelta: 50_000, memo: null, createdAt: ago(3 * HOUR) },
        { customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct', signedDelta: -30_000, memo: null, createdAt: ago(HOUR), appointmentId: 'a1' },
      ],
    });
    // 서버처럼: 차감취소가 생기면 지난 방문의 그 차감이 cancelled가 된다.
    let cancelled = false;
    const wallet: WalletApi = { ...base, cancelDeduct: async (entry, options) => {
      const done = await base.cancelDeduct(entry, options);
      cancelled = true;
      return done;
    } };
    const memory = createMemoryCustomerApi({ customers: [{ id: 'c1', name: '합성 하나', phone: null, memo: null }], visits: {} });
    const asked: string[] = [];
    const customers: CustomerApi = { ...memory, listVisits: async (_id, scope) => {
      asked.push(scope);
      if (scope === 'upcoming') return { items: [], nextCursor: null };
      return { items: [{ id: 'a1', startsAt: ago(2 * HOUR), menu: '합성 관리', status: 'completed', deductions: [
        { entryId: 'e1', unitType: 'amount', passName: null, amount: 30_000, cancelled },
      ] }], nextCursor: null };
    } };
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CustomerApiProvider value={customers}>
          <WalletApiProvider value={wallet}>
            <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/customers/c1'] })} />
          </WalletApiProvider>
        </CustomerApiProvider>
      </SessionLoaderProvider>,
    );

    const past = await screen.findByRole('list', { name: '지난 방문' });
    expect(past).toHaveTextContent('선불 30,000원 차감');
    expect(past).not.toHaveTextContent('차감취소');

    const region = await screen.findByRole('region', { name: '지갑' });
    await userEvent.click(await within(region).findByRole('button', { name: /^선불금 잔액/ }));
    const history = await within(region).findByRole('region', { name: '선불금 잔액 내역' });
    await within(history).findAllByRole('listitem');
    await userEvent.click(within(history).getByRole('button', { name: /취소$/ }));
    const dialog = await screen.findByRole('dialog', { name: '차감취소' });
    await userEvent.click(within(dialog).getByRole('button', { name: '차감취소' }));

    await waitFor(() => expect(screen.getByRole('list', { name: '지난 방문' })).toHaveTextContent('선불 30,000원 차감취소'));
    expect(asked.filter((s) => s === 'past')).toHaveLength(2);
    expect(asked.filter((s) => s === 'upcoming')).toHaveLength(1);
  });
});
