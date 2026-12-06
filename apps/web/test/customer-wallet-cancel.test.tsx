// F02-a 완료 카드 차감취소(설계 18): 내역 줄 [차감취소] → 확인 창 → 반대 거래, 원장에게만 안내. 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { createMemoryWalletApi, toWalletProblem, WalletApiProvider, type MemoryWalletSeed, type WalletApi } from '@/features/wallet/api';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { cancelNotice } from '@/features/wallet/model';
import { createHttp, HttpError, NetworkError } from '@/lib/http';
import { routes } from '@/routes';

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** 선불 50,000원 결제 → 완료 카드 차감 30,000원(1시간 전) → 수동 차감 1,000원. 잔액 19,000원. */
function seed(completionAt = ago(HOUR)): MemoryWalletSeed {
  return {
    passes: [],
    entries: [
      { customerId: 'c1', unitType: 'amount', passId: null, label: 'payment', signedDelta: 50_000, memo: null, createdAt: ago(3 * HOUR) },
      { customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct', signedDelta: -30_000, memo: null, createdAt: completionAt, appointmentId: 'a1' },
      { customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct', signedDelta: -1_000, memo: null, createdAt: ago(10 * 60 * 1000) },
    ],
  };
}

async function openHistory(wallet: WalletApi) {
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
  await userEvent.click(await within(region).findByRole('button', { name: /^선불금 잔액/ }));
  return { region, history: await within(region).findByRole('region', { name: '선불금 잔액 내역' }) };
}

const cancelButtons = (history: HTMLElement) => within(history).queryAllByRole('button', { name: /취소$/ });

describe('지갑 — 완료 카드 차감취소', () => {
  it('완료 카드 차감 줄에만 버튼, 확인하면 반대 거래가 생기고 잔액이 돌아오며 원장에게만 알린다', async () => {
    const api = createMemoryWalletApi(seed());
    const cancel = vi.spyOn(api, 'cancelDeduct');
    const { region, history } = await openHistory(api);
    await within(history).findAllByRole('listitem');
    expect(cancelButtons(history)).toHaveLength(1);

    await userEvent.click(cancelButtons(history)[0]!);
    const dialog = await screen.findByRole('dialog', { name: '차감취소' });
    expect(dialog).toHaveTextContent('선불금에 30,000원이 돌아와요');
    expect(dialog).toHaveTextContent('관리 완료와 방문 기록은 그대로예요');
    expect(dialog).toHaveTextContent('따로 기록한 결제·차감은 바뀌지 않아요');
    await userEvent.click(within(dialog).getByRole('button', { name: '차감취소' }));

    expect(cancel).toHaveBeenCalledWith({ id: expect.any(String), version: 1 }, { idempotencyKey: expect.any(String) });
    expect(await within(region).findByRole('button', { name: '선불금 잔액 49,000원' })).toBeInTheDocument();
    expect(within(region).getByRole('status')).toHaveTextContent('차감을 취소했어요. 관리 완료는 그대로예요.');
    const fresh = await within(region).findByRole('region', { name: '선불금 잔액 내역' });
    const rows = await within(fresh).findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('차감취소+30,000원');
    expect(rows.find((row) => row.textContent?.includes('-30,000원'))).toHaveTextContent('취소됨');
    expect(cancelButtons(fresh)).toHaveLength(0);
  });

  it('24시간이 지난 완료 차감에는 버튼이 없다', async () => {
    const { history } = await openHistory(createMemoryWalletApi(seed(ago(25 * HOUR))));
    await within(history).findAllByRole('listitem');
    expect(cancelButtons(history)).toHaveLength(0);
  });

  it('이미 나갔거나 발송 여부를 모르는 사후 문자가 있으면 직접 알려 달라고 원장에게만 안내한다', async () => {
    const api = createMemoryWalletApi(seed());
    const real = api.cancelDeduct.bind(api);
    vi.spyOn(api, 'cancelDeduct').mockImplementation(async (...args) => ({
      ...(await real(...args)), warnings: [
        { code: 'POST_VISIT_ALREADY_SENT', relatedIds: ['m1'] }, { code: 'POST_VISIT_SEND_UNCONFIRMED', relatedIds: ['m2'] }],
    }));
    const { region, history } = await openHistory(api);
    await userEvent.click((await within(history).findAllByRole('button', { name: /취소$/ }))[0]!);
    await userEvent.click(within(await screen.findByRole('dialog', { name: '차감취소' })).getByRole('button', { name: '차감취소' }));
    const status = await within(region).findByRole('status');
    expect(status).toHaveTextContent('차감 안내 문자는 이미 발송 요청이 접수됐어요.');
    expect(status).toHaveTextContent('차감 안내 문자의 발송 여부를 확인할 수 없어요.');
  });

  it('이미 취소됐으면(409) 문구를 보이고 다시 읽고 [차감취소]를 막는다. 결과를 모르면 같은 키로 다시 보낸다', async () => {
    const api = createMemoryWalletApi(seed());
    const summary = vi.spyOn(api, 'summary');
    const cancel = vi.spyOn(api, 'cancelDeduct')
      .mockRejectedValueOnce(new NetworkError())
      .mockRejectedValueOnce(new HttpError(409, 'DEDUCT_ALREADY_CANCELLED', { cancelEntryId: 'w9' }));
    const { history } = await openHistory(api);
    await userEvent.click((await within(history).findAllByRole('button', { name: /취소$/ }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: '차감취소' });
    await userEvent.click(within(dialog).getByRole('button', { name: '차감취소' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await userEvent.click(within(dialog).getByRole('button', { name: '차감취소' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('이미 취소된 차감이에요.');
    expect(within(dialog).getByRole('button', { name: '차감취소' })).toBeDisabled();
    const [first, second] = cancel.mock.calls;
    expect(second![1].idempotencyKey).toBe(first![1].idempotencyKey);
    expect(summary.mock.calls.length).toBeGreaterThan(1);
  });

  it('완료 카드 차감이 아니면(422) 전용 문구로 다시 읽고 [차감취소]를 막는다', async () => {
    const api = createMemoryWalletApi(seed());
    const cancel = vi.spyOn(api, 'cancelDeduct').mockRejectedValueOnce(new HttpError(422, 'DEDUCT_NOT_CANCELLABLE', {}));
    const { history } = await openHistory(api);
    await userEvent.click((await within(history).findAllByRole('button', { name: /취소$/ }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: '차감취소' });
    await userEvent.click(within(dialog).getByRole('button', { name: '차감취소' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('완료 카드로 한 차감만 취소할 수 있어요.');
    expect(within(dialog).getByRole('button', { name: '차감취소' })).toBeDisabled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('보완 카드만 치웠으면 사후 문자를 취소했다고 하지 않고 보완 카드를 치웠다고 알린다', () => {
    const dismissed = cancelNotice([{ code: 'POST_VISIT_FOLLOW_UP_DISMISSED', relatedIds: ['card1'] }]);
    expect(dismissed).toContain('보완 카드(연락처 채우기 등)도 치웠어요.');
    expect(dismissed).not.toContain('사후 문자도 취소했어요');
    expect(cancelNotice([{ code: 'POST_VISIT_CANCELLED', relatedIds: ['m1'] }])).toContain('보내기 전이던 사후 문자도 취소했어요.');
  });

  it('422 DEDUCT_NOT_CANCELLABLE은 다시 읽기(reload)다', () => {
    expect(toWalletProblem(new HttpError(422, 'DEDUCT_NOT_CANCELLABLE', {}))).toEqual({
      message: '완료 카드로 한 차감만 취소할 수 있어요. 최신 내역을 다시 불러왔으니 확인해 주세요.', reload: true,
    });
  });

  it('가짜 저장소도 24시간이 지나면 서버처럼 details.cancellableUntil을 준다', async () => {
    const createdAt = ago(25 * HOUR);
    const api = createMemoryWalletApi(seed(createdAt));
    const { items } = await api.entries('c1', { unitType: 'amount' });
    const completion = items.find((e) => e.appointmentId)!;
    const err = await api.cancelDeduct({ id: completion.id, version: 1 }, { idempotencyKey: 'k-expired' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('DEDUCT_CANCEL_EXPIRED');
    expect((err as HttpError).details).toEqual({ cancellableUntil: new Date(Date.parse(createdAt) + 24 * HOUR).toISOString() });
  });
});

describe('지갑 실제 API — 차감취소', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const walletEntry = { id: 'e2', customerId: 'c1', unitType: 'amount', passId: null, label: 'deduct_cancel', signedDelta: 30000, appointmentId: 'a1',
    cycleSeq: 1, reversesEntryId: 'e1', cancellableUntil: null, memo: null, version: 1, createdAt: '2026-12-10T11:00:00Z',
    updatedAt: '2026-12-10T11:00:00Z', prepaidBalance: 49000, remainingSessions: null };
  const warnings = [{ code: 'POST_VISIT_CANCELLED', relatedIds: ['m1'] }];

  it('거래 하위 주소로 version만 보내고, data의 walletEntry·warnings를 평평하게 돌려준다', async () => {
    const sent: { url: string; key: string; body: unknown }[] = [];
    const http = createHttp(async (url, init) => {
      sent.push({ url, key: (init.headers as Record<string, string>)['Idempotency-Key']!, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ success: true, data: { walletEntry, warnings }, error: null }),
        { status: 201, headers: { 'Content-Type': ENVELOPE } });
    });
    expect(await createHttpWalletApi(http).cancelDeduct({ id: 'e1', version: 1 }, { idempotencyKey: 'k1' })).toEqual({ ...walletEntry, warnings });
    expect(sent).toEqual([{ url: '/api/wallet-entries/e1/cancellations', key: 'k1', body: { version: 1 } }]);
  });
});
