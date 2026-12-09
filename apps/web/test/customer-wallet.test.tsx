// F3 고객 상세 지갑(S4, rev.3.1 §4.3 D-4): 요약 카드, 음수 경고, 항목별 거래 내역(커서). 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { createMemoryWalletApi, WalletApiProvider, type WalletApi } from '@/features/wallet/api';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { seedWallet } from '@/features/wallet/mockData';
import { createHttp } from '@/lib/http';
import { routes } from '@/routes';

const customers = () =>
  createMemoryCustomerApi({
    customers: [
      { id: 'c1', name: '합성 하나', phone: '01000000001', memo: null, version: 1, active: true },
      { id: 'c3', name: '합성 셋', phone: '01000000003', memo: null, version: 1, active: true },
      { id: 'c5', name: '합성 다섯', phone: '01000000005', memo: null, version: 1, active: true },
    ],
    visits: {},
  });

function renderWallet(customerId: string, wallet: WalletApi = createMemoryWalletApi()) {
  const router = createMemoryRouter(routes, { initialEntries: [`/customers/${customerId}`] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={customers()}>
        <WalletApiProvider value={wallet}>
          <RouterProvider router={router} />
        </WalletApiProvider>
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  return screen.findByRole('region', { name: '지갑' });
}

describe('고객 상세 — 지갑 요약', () => {
  it('횟수권(대표 먼저, 메뉴)과 선불금 잔액을 카드로 보이고, 내역은 처음에 닫혀 있다', async () => {
    const region = await renderWallet('c1');
    const cards = await within(region).findAllByRole('button', { expanded: false });
    expect(cards.map((b) => b.getAttribute('aria-label'))).toEqual(['윤곽관리 10회권 6회', '수분진정 5회권 2회', '선불금 잔액 320,000원']);
    expect(cards[0]).toHaveTextContent('대표');
    expect(cards[0]).toHaveTextContent('메뉴 윤곽관리');
    expect(cards[1]).not.toHaveTextContent('대표');
    expect(within(region).queryByRole('region')).toBeNull();
  });

  it('음수 잔액·잔여 횟수는 빨간 글자와 부족 배지로 보인다(실패가 아니다)', async () => {
    const region = await renderWallet('c3');
    const pass = await within(region).findByRole('button', { name: '등관리 3회권 -1회' });
    const prepaid = within(region).getByRole('button', { name: '선불금 잔액 -30,000원' });
    expect(within(pass).getByText('-1회')).toHaveClass('text-critical-text');
    expect(pass).toHaveTextContent('횟수 부족');
    expect(within(prepaid).getByText('-30,000원')).toHaveClass('text-critical-text');
    expect(prepaid).toHaveTextContent('잔액 부족');
  });

  it('지갑이 비어도 선불금 0원 카드는 보인다', async () => {
    const region = await renderWallet('c5');
    expect(await within(region).findByRole('button', { name: '선불금 잔액 0원' })).toBeInTheDocument();
  });

  it('불러오기에 실패하면 다시 불러올 수 있다', async () => {
    const api = createMemoryWalletApi();
    const summary = vi.spyOn(api, 'summary').mockRejectedValueOnce(new Error('down'));
    const region = await renderWallet('c1', api);
    await userEvent.click(await within(region).findByRole('button', { name: '다시 불러오기' }));
    expect(await within(region).findByRole('button', { name: '선불금 잔액 320,000원' })).toBeInTheDocument();
    expect(summary).toHaveBeenCalledTimes(2);
  });
});

describe('고객 상세 — 지갑 내역', () => {
  it('카드를 누르면 그 항목의 거래만 최신순으로 펼치고, 다시 누르면 닫는다', async () => {
    const region = await renderWallet('c1');
    const pass = await within(region).findByRole('button', { name: '윤곽관리 10회권 6회' });
    await userEvent.click(pass);
    expect(pass).toHaveAttribute('aria-expanded', 'true');
    const history = await within(region).findByRole('region', { name: '윤곽관리 10회권 내역' });
    const rows = await within(history).findAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('차감-4회'), expect.stringContaining('결제+10회')]);
    expect(rows[0]).toHaveTextContent('11월 18일(수) 오후 4:10');
    await userEvent.click(pass);
    expect(within(region).queryByRole('region', { name: '윤곽관리 10회권 내역' })).toBeNull();
  });

  it('내역만 실패하면 잔액은 그대로 보이고 내역만 다시 읽는다', async () => {
    const api = createMemoryWalletApi();
    const summary = vi.spyOn(api, 'summary');
    const entries = vi.spyOn(api, 'entries').mockRejectedValueOnce(new Error('down'));
    const region = await renderWallet('c1', api);
    const balance = await within(region).findByRole('button', { name: '선불금 잔액 320,000원' });
    await userEvent.click(balance);
    const history = within(region).getByRole('region', { name: '선불금 잔액 내역' });
    const retry = await within(history).findByRole('button', { name: '다시 불러오기' });
    expect(balance).toBeVisible();
    await userEvent.click(retry);
    expect(await within(history).findAllByRole('listitem')).toHaveLength(1);
    expect(summary).toHaveBeenCalledTimes(1);
    expect(entries).toHaveBeenCalledTimes(2);
  });

  it('nextCursor가 있으면 [더 보기]로 이어 붙인다', async () => {
    const seed = seedWallet();
    for (let i = 0; i < 25; i++) {
      seed.entries.push({ customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct', signedDelta: -1000, memo: null, createdAt: `2026-11-${String(i + 3).padStart(2, '0')}T01:00:00Z` });
    }
    const region = await renderWallet('c1', createMemoryWalletApi(seed));
    await userEvent.click(await within(region).findByRole('button', { name: /^선불금 잔액/ }));
    const history = await within(region).findByRole('region', { name: '선불금 잔액 내역' });
    expect(await within(history).findAllByRole('listitem')).toHaveLength(20);
    await userEvent.click(within(history).getByRole('button', { name: '더 보기' }));
    expect(await within(history).findAllByRole('listitem')).toHaveLength(26);
    expect(within(history).queryByRole('button', { name: '더 보기' })).toBeNull();
  });
});

describe('고객 상세 — 지갑 내역 중복 요청', () => {
  it('[더 보기]를 응답 전에 두 번 눌러도 같은 쪽을 한 번만 붙인다(#125 리뷰)', async () => {
    const seed = seedWallet();
    for (let i = 0; i < 25; i++) {
      seed.entries.push({ customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct', signedDelta: -1000, memo: null, createdAt: `2026-11-${String(i + 3).padStart(2, '0')}T01:00:00Z` });
    }
    const api = createMemoryWalletApi(seed);
    const real = api.entries.bind(api);
    let release: () => void = () => {};
    const entries = vi.spyOn(api, 'entries').mockImplementation(async (customerId, item, cursor) => {
      if (cursor) await new Promise<void>((r) => (release = r));
      return real(customerId, item, cursor);
    });
    const region = await renderWallet('c1', api);
    await userEvent.click(await within(region).findByRole('button', { name: /^선불금 잔액/ }));
    const history = await within(region).findByRole('region', { name: '선불금 잔액 내역' });
    const more = await within(history).findByRole('button', { name: '더 보기' });
    await userEvent.click(more);
    await userEvent.click(more);
    expect(within(history).getByRole('button', { name: '불러오는 중…' })).toBeDisabled();
    release();
    await waitFor(() => expect(within(history).getAllByRole('listitem')).toHaveLength(26));
    expect(entries.mock.calls.filter(([, , cursor]) => cursor)).toHaveLength(1);
  });
});

describe('지갑 실제 API', () => {
  it('세션 경로로 요약·내역을 읽는다(매장 ID 없음)', async () => {
    const calls: string[] = [];
    const http = createHttp(async (url, init) => {
      calls.push(`${init.method} ${url}`);
      const data = url.endsWith('/wallet') ? { wallet: { prepaidBalance: 0, passes: [] } } : { walletEntries: [], nextCursor: null };
      return new Response(JSON.stringify({ success: true, data, error: null }), { status: 200 });
    });
    const api = createHttpWalletApi(http);
    await api.summary('c1');
    await api.entries('c1', { unitType: 'sessions', passId: 'p1' }, 'cur');
    await api.entries('c1', { unitType: 'amount' });
    expect(calls).toEqual([
      'GET /api/customers/c1/wallet',
      'GET /api/customers/c1/wallet/entries?unitType=sessions&passId=p1&cursor=cur&limit=20',
      'GET /api/customers/c1/wallet/entries?unitType=amount&limit=20',
    ]);
  });

  it('1단계 호환: 요약은 옛 서버(data에 바로)·전환 서버(둘 다)·새 서버(wallet만) 응답을 모두 같은 값으로 읽는다', async () => {
    const wallet = { prepaidBalance: 20_000, passes: [] };
    const replies = [wallet, { wallet, ...wallet }, { wallet }];
    const http = createHttp(async () => new Response(JSON.stringify({ success: true, data: replies.shift(), error: null }), { status: 200 }));
    const api = createHttpWalletApi(http);
    for (let i = 0; i < 3; i++) expect(await api.summary('c1')).toEqual(wallet);
  });
});
