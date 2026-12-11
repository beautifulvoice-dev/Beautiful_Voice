// 지갑 거래 고치기·지움 표시(D-138): 내역 줄 [고치기]·[지움] → 창 → 잔액·내역 다시 읽기. 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { createMemoryWalletApi, toWalletProblem, WalletApiProvider, type MemoryWalletSeed, type WalletApi } from '@/features/wallet/api';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { patchNotice } from '@/features/wallet/model';
import { createHttp, HttpError } from '@/lib/http';
import { routes } from '@/routes';

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const amount = { customerId: 'c1', unitType: 'amount', passId: null, memo: null } as const;

/** 장부에서 옮긴 외상 -20,000원 → 결제 50,000원 → 완료 카드 차감 30,000원(1시간 전) → 손으로 넣은 차감 1,000원. 잔액 -1,000원. */
const seed = (): MemoryWalletSeed => ({
  passes: [],
  entries: [
    { ...amount, label: 'opening_balance', signedDelta: -20_000, createdAt: ago(5 * HOUR) },
    { ...amount, label: 'payment', signedDelta: 50_000, createdAt: ago(3 * HOUR) },
    { ...amount, label: 'deduct', signedDelta: -30_000, createdAt: ago(HOUR), appointmentId: 'a1' },
    { ...amount, label: 'deduct', signedDelta: -1_000, createdAt: ago(10 * 60 * 1000) },
  ],
});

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
  const history = () => within(region).findByRole('region', { name: '선불금 잔액 내역' });
  /** 내역 줄의 버튼: act('결제 +50,000원', '고치기') */
  const act = async (row: string, action: string) =>
    userEvent.click(await within(await history()).findByRole('button', { name: new RegExp(`${row.replace('+', '\\+')} ${action}$`, 'u') }));
  return { region, history, act };
}

const entryOf = async (api: WalletApi, signedDelta: number) =>
  (await api.entries('c1', { unitType: 'amount' })).items.find((e) => e.signedDelta === signedDelta)!;
const patchError = (api: WalletApi, id: string, patch: Parameters<WalletApi['patchEntry']>[2], key: string) =>
  api.patchEntry('c1', id, patch, { idempotencyKey: key }).then(() => null, (err: HttpError) => [err.status, err.code, err.details.fields]);

describe('지갑 — 거래 고치기·지움', () => {
  it('손으로 넣은 결제를 고친다: 바뀐 게 없으면 저장이 막히고, 바뀐 칸만 version과 함께 보내며, 잔액과 내역을 다시 읽는다', async () => {
    const api = createMemoryWalletApi(seed());
    const patch = vi.spyOn(api, 'patchEntry');
    const { region, history, act } = await openHistory(api);
    await act('결제 +50,000원', '고치기');
    const dialog = await screen.findByRole('dialog', { name: '거래 고치기' });
    const save = within(dialog).getByRole('button', { name: '저장' });
    expect(save).toBeDisabled();
    // 같은 부호끼리만 고른다 — 결제 줄에는 차감·결제취소가 없다.
    expect(within(dialog).queryByText('차감')).not.toBeInTheDocument();

    await userEvent.clear(within(dialog).getByLabelText('금액'));
    await userEvent.type(within(dialog).getByLabelText('금액'), '60,000');
    await userEvent.click(within(dialog).getByText('보상 적립'));
    await userEvent.type(within(dialog).getByLabelText('메모 (선택)'), '사과 적립');
    await userEvent.click(save);

    expect(patch).toHaveBeenCalledWith('c1', expect.any(String), { version: 1, value: 60_000, label: 'refund', memo: '사과 적립' },
      { idempotencyKey: expect.any(String) });
    expect(await within(region).findByRole('button', { name: '선불금 잔액 9,000원' })).toBeInTheDocument();
    expect(within(region).getByRole('status')).toHaveTextContent('거래를 고쳤어요.');
    expect(await within(await history()).findByText('사과 적립')).toBeInTheDocument();
    expect(await entryOf(api, 60_000)).toMatchObject({ label: 'refund', version: 2 });
  });

  it('예약에 딸린 차감과 장부에서 옮긴 거래는 종류가 잠긴다. 고친 완료 카드 차감은 [차감취소]가 사라지고 서버도 막는다', async () => {
    const api = createMemoryWalletApi(seed());
    const { region, history, act } = await openHistory(api);
    expect(await within(await history()).findAllByRole('button', { name: /취소$/ })).toHaveLength(1);
    await act('차감 -30,000원', '고치기');
    let dialog = await screen.findByRole('dialog', { name: '거래 고치기' });
    expect(dialog).toHaveTextContent('종류(차감)는 바꿀 수 없어요. 예약에 딸린 거래예요.');
    expect(within(dialog).queryByText('결제취소')).not.toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText('금액'));
    await userEvent.type(within(dialog).getByLabelText('금액'), '25000');
    await userEvent.click(within(dialog).getByRole('button', { name: '저장' }));
    expect(await within(region).findByRole('button', { name: '선불금 잔액 4,000원' })).toBeInTheDocument();
    await within(await history()).findByRole('button', { name: /차감 -25,000원 고치기$/ });
    expect(within(await history()).queryAllByRole('button', { name: /취소$/ })).toHaveLength(0);
    const completion = await entryOf(api, -25_000);
    await expect(api.cancelDeduct({ id: completion.id, version: completion.version }, { idempotencyKey: 'k-cancel' }))
      .rejects.toMatchObject({ status: 409, code: 'DEDUCT_EDITED' });

    // 장부에서 옮긴 값은 크기만 고친다 — 부호(외상)는 그대로.
    await act('장부에서 옮김 -20,000원', '고치기');
    dialog = await screen.findByRole('dialog', { name: '거래 고치기' });
    expect(dialog).toHaveTextContent('장부에서 옮긴 거래예요.');
    await userEvent.clear(within(dialog).getByLabelText('금액'));
    await userEvent.type(within(dialog).getByLabelText('금액'), '5000');
    await userEvent.click(within(dialog).getByRole('button', { name: '저장' }));
    expect(await within(region).findByRole('button', { name: '선불금 잔액 19,000원' })).toBeInTheDocument();
  });

  it('메모만 고친 완료 카드 차감은 차감취소가 그대로 된다(D-156)', async () => {
    const api = createMemoryWalletApi(seed());
    const { id, version } = await entryOf(api, -30_000);
    const patched = await api.patchEntry('c1', id, { version, memo: '합성 메모' }, { idempotencyKey: 'k-memo' });
    expect(patched.walletEntry).toMatchObject({ memo: '합성 메모', version: version + 1 });
    expect(patched.walletEntry.cancellableUntil).not.toBeNull();
    await expect(api.cancelDeduct({ id, version: version + 1 }, { idempotencyKey: 'k-cancel' })).resolves.toBeTruthy();
  });

  it('지움은 한 번 확인받고, 지운 거래는 내역과 잔액에서 빠진다', async () => {
    const api = createMemoryWalletApi(seed());
    const patch = vi.spyOn(api, 'patchEntry');
    const { region, history, act } = await openHistory(api);
    await act('차감 -1,000원', '지움');
    const dialog = await screen.findByRole('dialog', { name: '거래 지우기' });
    expect(dialog).toHaveTextContent('내역에서 사라지고 선불금 잔액에서 빠져요.');
    expect(patch).not.toHaveBeenCalled();
    // 되돌릴 수 없는 동작이라 확인 버튼만 빨간색이다("변경 버리기"와 같은 모양).
    expect(within(dialog).getByRole('button', { name: '지움' })).toHaveClass('seed-action-button--variant_criticalSolid');
    await userEvent.click(within(dialog).getByRole('button', { name: '지움' }));

    expect(patch).toHaveBeenCalledWith('c1', expect.any(String), { version: 1, voided: true }, { idempotencyKey: expect.any(String) });
    expect(await within(region).findByRole('button', { name: '선불금 잔액 0원' })).toBeInTheDocument();
    expect(within(region).getByRole('status')).toHaveTextContent('거래를 지웠어요.');
    expect(await within(await history()).findAllByRole('listitem')).toHaveLength(3);
    expect(within(await history()).queryByText('-1,000원')).not.toBeInTheDocument();
  });

  it('되돌린 차감 한 쌍(원래 차감·차감취소 거래)에는 [고치기]·[지움]이 없고, 가짜 서버도 422로 막는다', async () => {
    const api = createMemoryWalletApi(seed());
    const completion = await entryOf(api, -30_000);
    const cancel = await api.cancelDeduct({ id: completion.id, version: 1 }, { idempotencyKey: 'k-cancel' });
    const { history } = await openHistory(api);
    const names = (await within(await history()).findAllByRole('button')).map((b) => b.getAttribute('aria-label'));
    expect(names.filter((n) => /30,000원 (고치기|지움)$/u.test(n ?? ''))).toEqual([]);
    expect(names.filter((n) => /(고치기|지움)$/u.test(n ?? ''))).toHaveLength(6);

    const blocked = [422, 'VALIDATION_FAILED', [{ field: 'entryId', code: 'NOT_ALLOWED' }]];
    expect(await patchError(api, completion.id, { version: 1, voided: true }, 'k1')).toEqual(blocked);
    expect(await patchError(api, cancel.id, { version: 1, memo: '고침' }, 'k2')).toEqual(blocked);
    expect(toWalletProblem(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'entryId', code: 'NOT_ALLOWED' }] })))
      .toEqual({ message: '되돌린 차감은 고칠 수 없어요.', reload: true });
  });

  it('그사이 다른 곳에서 바뀌었으면(409) 알리고 다시 읽고 저장을 막는다. 이미 나간 사후 문자는 저장 뒤에 알린다', async () => {
    const api = createMemoryWalletApi(seed());
    const summary = vi.spyOn(api, 'summary');
    const real = api.patchEntry.bind(api);
    vi.spyOn(api, 'patchEntry')
      .mockRejectedValueOnce(new HttpError(409, 'VERSION_CONFLICT', { currentVersion: 2 }))
      .mockImplementation(async (...args) => ({ ...(await real(...args)), warnings: [{ code: 'POST_VISIT_ALREADY_SENT', relatedIds: ['m1'] }] }));
    const { region, act } = await openHistory(api);
    await act('차감 -30,000원', '지움');
    let dialog = await screen.findByRole('dialog', { name: '거래 지우기' });
    const reads = summary.mock.calls.length;
    await userEvent.click(within(dialog).getByRole('button', { name: '지움' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서 지갑이 바뀌었어요.');
    expect(within(dialog).getByRole('button', { name: '지움' })).toBeDisabled();
    expect(summary.mock.calls.length).toBeGreaterThan(reads);

    await userEvent.click(within(dialog).getByRole('button', { name: '닫기' }));
    await act('차감 -30,000원', '지움');
    dialog = await screen.findByRole('dialog', { name: '거래 지우기' });
    await userEvent.click(within(dialog).getByRole('button', { name: '지움' }));
    expect(await within(region).findByText('거래를 지웠어요. 이미 발송된 사후 문자의 잔액·횟수 안내와 달라집니다.')).toBeInTheDocument();
  });

  it('가짜 서버 규칙: 다른 부호 종류·낡은 버전·없는 거래를 서버처럼 거절하고, 바뀐 게 없으면 버전을 올리지 않는다', async () => {
    const api = createMemoryWalletApi(seed());
    const { id } = await entryOf(api, 50_000);
    expect(await patchError(api, id, { version: 1, label: 'deduct' }, 'k1')).toEqual([422, 'VALIDATION_FAILED', [{ field: 'label', code: 'NOT_ALLOWED' }]]);
    expect(await patchError(api, id, { version: 9, value: 1 }, 'k2')).toEqual([409, 'VERSION_CONFLICT', undefined]);
    expect(await patchError(api, 'none', { version: 1, voided: true }, 'k3')).toEqual([404, 'NOT_FOUND', undefined]);
    const same = await api.patchEntry('c1', id, { version: 1, value: 50_000 }, { idempotencyKey: 'k4' });
    expect(same).toMatchObject({ walletEntry: { version: 1, signedDelta: 50_000 }, balanceAfter: -1_000, warnings: [] });
  });

  it('안 나간 사후 문자를 취소했거나 보완 카드를 치웠으면 저장 뒤에 알린다(D-151). 종류 변경 거절(422)은 다시 읽기다', () => {
    const warnings = (['POST_VISIT_CANCELLED', 'POST_VISIT_FOLLOW_UP_DISMISSED', 'POST_VISIT_SEND_UNCONFIRMED'] as const)
      .map((code) => ({ code, relatedIds: ['x1'] }));
    expect(patchNotice(false, warnings)).toBe('거래를 고쳤어요. 보내기 전이던 사후 문자도 취소했어요. '
      + '아직 못 보낸 사후 문자의 보완 카드(연락처 채우기 등)도 치웠어요. 차감 안내 문자의 발송 여부를 확인할 수 없어요. 필요하면 손님에게 직접 알려 주세요.');
    expect(toWalletProblem(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'label', code: 'NOT_ALLOWED' }] })))
      .toEqual({ message: '이 거래는 종류를 바꿀 수 없어요. 최신 내역을 다시 불러왔으니 확인해 주세요.', reload: true });
  });
});

describe('지갑 실제 API — 거래 고치기·지움', () => {
  it('고객 아래 PATCH로 본문을 그대로 보내고, 공통 응답의 data를 돌려준다', async () => {
    const data = { walletEntry: { id: 'e1', version: 2 }, balanceAfter: 9_000, warnings: [] };
    const sent: unknown[] = [];
    const http = createHttp(async (url, init) => {
      sent.push([init.method, url, (init.headers as Record<string, string>)['Idempotency-Key'], JSON.parse(init.body as string)]);
      return new Response(JSON.stringify({ success: true, data, error: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    expect(await createHttpWalletApi(http).patchEntry('c1', 'e1', { version: 1, voided: true }, { idempotencyKey: 'k1' })).toEqual(data);
    expect(sent).toEqual([['PATCH', '/api/customers/c1/wallet/entries/e1', 'k1', { version: 1, voided: true }]]);
  });
});
