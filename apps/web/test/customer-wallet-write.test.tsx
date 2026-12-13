// F3 고객 상세 지갑 쓰기(S4, 설계 13 §3·§5): 결제·차감 기록, 횟수권 발급, 409·422·결과 모름 처리. 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { createMemorySettingsApi, SettingsApiProvider, type SettingsApi } from '@/features/settings/api';
import { seedSettings } from '@/features/settings/mockData';
import { createMemoryWalletApi, WalletApiProvider, type WalletApi } from '@/features/wallet/api';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { createHttp, HttpError, NetworkError } from '@/lib/http';
import { routes } from '@/routes';

function renderWallet(wallet: WalletApi = createMemoryWalletApi(), settings: SettingsApi = createMemorySettingsApi()) {
  const customers = createMemoryCustomerApi({
    customers: [{ id: 'c1', name: '합성 하나', phone: '01000000001', memo: null, version: 1, active: true }],
    visits: {},
  });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={customers}>
        <SettingsApiProvider value={settings}>
          <WalletApiProvider value={wallet}>
            <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/customers/c1'] })} />
          </WalletApiProvider>
        </SettingsApiProvider>
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  return screen.findByRole('region', { name: '지갑' });
}

async function openEntry(region: HTMLElement) {
  await userEvent.click(await within(region).findByRole('button', { name: '+ 내역 추가' }));
  return screen.findByRole('dialog', { name: '내역 추가' });
}

async function fillEntry(dialog: HTMLElement, value: string) {
  await userEvent.type(within(dialog).getByLabelText('금액'), value);
  await userEvent.click(within(dialog).getByRole('button', { name: '기록' }));
}

describe('지갑 — 결제·차감 기록', () => {
  it('선불금 결제를 기록하면 잔액이 바뀌고, 그 항목 내역이 열려 새 줄이 보인다', async () => {
    const api = createMemoryWalletApi();
    const record = vi.spyOn(api, 'record');
    const region = await renderWallet(api);
    const dialog = await openEntry(region);
    expect(within(dialog).getByLabelText('항목')).toHaveTextContent('선불금 (지금 320,000원)');
    await userEvent.type(within(dialog).getByLabelText('메모 (선택)'), '충전');
    await fillEntry(dialog, '50,000');
    expect(record).toHaveBeenCalledWith(
      { customerId: 'c1', unitType: 'amount', label: 'payment', value: 50000, memo: '충전' },
      { idempotencyKey: expect.any(String) },
    );
    expect(await within(region).findByRole('button', { name: '선불금 잔액 370,000원' })).toHaveAttribute('aria-expanded', 'true');
    const history = await within(region).findByRole('region', { name: '선불금 잔액 내역' });
    expect((await within(history).findAllByRole('listitem'))[0]).toHaveTextContent('결제+50,000원충전');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('열린 횟수권에서 차감하면 그 횟수권으로 기록되고, 음수가 되면 빨간 경고로 보인다', async () => {
    const region = await renderWallet();
    await userEvent.click(await within(region).findByRole('button', { name: '수분진정 5회권 2회' }));
    const dialog = await openEntry(region);
    expect(within(dialog).getByLabelText('항목')).toHaveTextContent('수분진정 5회권 (지금 2회)');
    await userEvent.click(within(dialog).getByText('차감 (−)'));
    await userEvent.type(within(dialog).getByLabelText('횟수'), '3');
    await userEvent.click(within(dialog).getByRole('button', { name: '기록' }));
    const card = await within(region).findByRole('button', { name: '수분진정 5회권 -1회' });
    expect(within(card).getByText('-1회')).toHaveClass('text-critical-text');
  });

  it('값이 비었거나 0이면 보내지 않는다', async () => {
    const api = createMemoryWalletApi();
    const record = vi.spyOn(api, 'record');
    const dialog = await openEntry(await renderWallet(api));
    await fillEntry(dialog, '0');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('1 이상의 숫자로 적어 주세요');
    expect(record).not.toHaveBeenCalled();
  });

  it('상한(DB integer)을 넘으면 하한 안내 대신 상한을 알리고 보내지 않는다(QA-06)', async () => {
    const api = createMemoryWalletApi();
    const record = vi.spyOn(api, 'record');
    const dialog = await openEntry(await renderWallet(api));
    await fillEntry(dialog, '2147483648');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('2,147,483,647 이하로 적어 주세요');
    expect(record).not.toHaveBeenCalled();
  });
});

describe('지갑 — 저장 실패', () => {
  it('422 횟수권 NOT_FOUND면 다시 고르라고 하고 요약을 새로 읽는다(창은 그대로)', async () => {
    const api = createMemoryWalletApi();
    vi.spyOn(api, 'record').mockRejectedValueOnce(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'passId', code: 'NOT_FOUND' }] }));
    const summary = vi.spyOn(api, 'summary');
    const dialog = await openEntry(await renderWallet(api));
    await fillEntry(dialog, '1000');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('횟수권을 찾지 못했어요. 다시 골라 주세요.');
    expect(summary).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('dialog', { name: '내역 추가' })).toBeInTheDocument();
  });

  it('409면 최신 내용을 다시 불러왔다고 알린다', async () => {
    const api = createMemoryWalletApi();
    vi.spyOn(api, 'record').mockRejectedValueOnce(new HttpError(409, 'VERSION_CONFLICT'));
    const summary = vi.spyOn(api, 'summary');
    const dialog = await openEntry(await renderWallet(api));
    await fillEntry(dialog, '1000');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서 지갑이 바뀌었어요');
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it('결과를 모르면(연결 끊김) 같은 키로 다시 보내고, 서버가 거절한 뒤에는 새 키를 쓴다', async () => {
    const api = createMemoryWalletApi();
    const record = vi.spyOn(api, 'record')
      .mockRejectedValueOnce(new NetworkError())
      .mockRejectedValueOnce(new HttpError(422, 'IDEMPOTENCY_KEY_REUSED'));
    const dialog = await openEntry(await renderWallet(api));
    await fillEntry(dialog, '1000');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await userEvent.click(within(dialog).getByRole('button', { name: '기록' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('저장하지 못했어요');
    await userEvent.click(within(dialog).getByRole('button', { name: '기록' }));
    const keys = record.mock.calls.map(([, o]) => o.idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });
});

describe('지갑 — 결과 모름 뒤 창 닫기', () => {
  it('응답을 못 받고 창을 닫았다 다시 열어 같은 내용을 보내도 같은 키를 쓰고, 요약을 다시 읽는다(#126 리뷰)', async () => {
    const api = createMemoryWalletApi();
    const record = vi.spyOn(api, 'record').mockRejectedValueOnce(new NetworkError());
    const summary = vi.spyOn(api, 'summary');
    const region = await renderWallet(api);
    await fillEntry(await openEntry(region), '1000');
    expect(await screen.findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    expect(summary).toHaveBeenCalledTimes(2);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '변경 버리기' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await fillEntry(await openEntry(region), '1000');
    expect(await within(region).findByRole('button', { name: '선불금 잔액 321,000원' })).toBeInTheDocument();
    const keys = record.mock.calls.map(([, o]) => o.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });
});

it.each(['내역 추가', '횟수권 추가'])('%s를 닫을 때 계속 입력하면 편집값과 초점이 돌아온다', async (title) => {
  const region = await renderWallet();
  await userEvent.click(await within(region).findByRole('button', { name: title === '내역 추가' ? '+ 내역 추가' : '+ 횟수권' }));
  const dialog = await screen.findByRole('dialog', { name: title });
  const input = within(dialog).getByLabelText(title === '내역 추가' ? '금액' : '횟수권 이름');
  const value = title === '내역 추가' ? '15000' : '합성 횟수권';
  await userEvent.type(input, value);
  await userEvent.click(within(dialog).getByRole('button', { name: '닫기' }));
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '계속 입력' }));
  expect(input).toHaveValue(value);
  await waitFor(() => expect(input).toHaveFocus());
});

describe('지갑 — 횟수권 발급', () => {
  it('메뉴·이름·횟수로 발급하고, 대표로 고르면 기존 대표가 빠진다', async () => {
    const api = createMemoryWalletApi();
    const issue = vi.spyOn(api, 'issuePass');
    const region = await renderWallet(api);
    await userEvent.click(await within(region).findByRole('button', { name: '+ 횟수권' }));
    const dialog = await screen.findByRole('dialog', { name: '횟수권 추가' });
    await userEvent.click(within(dialog).getByRole('button', { name: '추가' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('메뉴를 골라 주세요');
    await userEvent.click(within(dialog).getByLabelText('메뉴'));
    await userEvent.click(await screen.findByRole('option', { name: '등 관리' }));
    await userEvent.type(within(dialog).getByLabelText('횟수권 이름'), '등 관리 10회권');
    await userEvent.type(within(dialog).getByLabelText('횟수'), '10');
    expect(within(dialog).getByLabelText('대표 횟수권으로')).not.toBeChecked();
    await userEvent.click(within(dialog).getByLabelText('대표 횟수권으로'));
    expect(dialog).toHaveTextContent('지금 대표 횟수권은 대표에서 빠져요');
    await userEvent.click(within(dialog).getByRole('button', { name: '추가' }));
    expect(issue).toHaveBeenCalledWith(
      { customerId: 'c1', name: '등 관리 10회권', menuId: 'menu-2', sessions: 10, isPrimary: true },
      { idempotencyKey: expect.any(String) },
    );
    const card = await within(region).findByRole('button', { name: '등 관리 10회권 10회' });
    expect(card).toHaveTextContent('대표');
    expect(within(region).getByRole('button', { name: '윤곽관리 10회권 6회' })).not.toHaveTextContent('대표');
    expect(within(region).getByRole('button', { name: '선불금 잔액 320,000원' })).toBeInTheDocument();
  });
});

describe('지갑 — 긴 드롭다운', () => {
  it('메뉴가 많으면 목록은 280px에서 스크롤되고, 맨 아래 메뉴도 고를 수 있다', async () => {
    const seed = seedSettings();
    const base = seed.menus[0]!;
    seed.menus = Array.from({ length: 30 }, (_, i) => ({ ...base, id: `menu-x${i + 1}`, name: `합성 메뉴 ${i + 1}`, active: true }));
    const api = createMemoryWalletApi();
    const spy = vi.spyOn(api, 'issuePass');
    const region = await renderWallet(api, createMemorySettingsApi(seed));
    await userEvent.click(await within(region).findByRole('button', { name: '+ 횟수권' }));
    const dialog = await screen.findByRole('dialog', { name: '횟수권 추가' });
    await userEvent.click(within(dialog).getByLabelText('메뉴'));
    const last = await screen.findByRole('option', { name: '합성 메뉴 30' });
    expect(screen.getAllByRole('option')).toHaveLength(30);
    expect(screen.getByRole('listbox')).toHaveClass('max-h-[280px]', 'overflow-y-auto');
    await userEvent.click(last);
    expect(within(dialog).getByLabelText('메뉴')).toHaveTextContent('합성 메뉴 30');
    await userEvent.type(within(dialog).getByLabelText('횟수권 이름'), '합성 30회권');
    await userEvent.type(within(dialog).getByLabelText('횟수'), '3');
    await userEvent.click(within(dialog).getByRole('button', { name: '추가' }));
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ menuId: 'menu-x30' }), expect.anything());
  });
});

describe('지갑 실제 API — 쓰기', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const recorded = { id: 'e1', customerId: 'c1', unitType: 'sessions', passId: 'p1', label: 'deduct', signedDelta: -1, appointmentId: null,
    cycleSeq: null, memo: null, version: 1, createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z', prepaidBalance: null, remainingSessions: 4 };
  const pass = { id: 'p2', customerId: 'c1', name: '합성 5회권', menuId: 'm1', menuName: '합성 메뉴', remainingSessions: 5, isPrimary: false, version: 1 };

  it('세션 경로로 공통 응답을 요청하고 Idempotency-Key를 붙여, data.walletEntry·data.pass를 돌려준다', async () => {
    const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const http = createHttp(async (url, init) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
      const data = url.endsWith('/passes') ? { pass } : { walletEntry: recorded };
      return new Response(JSON.stringify({ success: true, data, error: null }), { status: 201, headers: { 'Content-Type': ENVELOPE } });
    });
    const api = createHttpWalletApi(http);
    expect(await api.record({ customerId: 'c1', unitType: 'sessions', passId: 'p1', label: 'deduct', value: 1 }, { idempotencyKey: 'k1' })).toEqual(recorded);
    expect(await api.issuePass({ customerId: 'c1', name: '합성 5회권', menuId: 'm1', sessions: 5 }, { idempotencyKey: 'k2' })).toEqual(pass);
    expect(sent.map(({ url, headers }) => [url, headers['Idempotency-Key'], headers.Accept])).toEqual([
      ['/api/wallet-entries', 'k1', `${ENVELOPE}, application/json;q=0.9`],
      ['/api/passes', 'k2', `${ENVELOPE}, application/json;q=0.9`],
    ]);
    expect(sent[0]!.body).toEqual({ customerId: 'c1', unitType: 'sessions', passId: 'p1', label: 'deduct', value: 1 });
  });

  it('공통 응답 오류는 error.code로 읽는다', async () => {
    const http = createHttp(async () => new Response(
      JSON.stringify({ success: false, data: null, error: { code: 'IDEMPOTENCY_KEY_REUSED', message: '합성', details: {} } }),
      { status: 422, headers: { 'Content-Type': ENVELOPE } },
    ));
    await expect(createHttpWalletApi(http).record({ customerId: 'c1', unitType: 'amount', label: 'payment', value: 1 }, { idempotencyKey: 'k1' }))
      .rejects.toMatchObject({ status: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('감싼 성공인데 data.pass가 없으면 결과 모름(NetworkError)으로 본다', async () => {
    const http = createHttp(async () => new Response(JSON.stringify({ success: true, data: {}, error: null }),
      { status: 201, headers: { 'Content-Type': ENVELOPE } }));
    await expect(createHttpWalletApi(http).issuePass({ customerId: 'c1', name: '합성', menuId: 'm1', sessions: 1 }, { idempotencyKey: 'k1' }))
      .rejects.toBeInstanceOf(NetworkError);
  });
});
