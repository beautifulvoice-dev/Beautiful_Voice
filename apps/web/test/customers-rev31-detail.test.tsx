// F3 고객 상세 rev.3.1(BEA-227 ⑥, 설계 2026-11-29 G4~G7·F2): 기록 사항(쌓기), 수신 거부(켤 때만 확인), 배지 2종. 합성 데이터만.
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider, type CustomerApi } from '@/features/customers/api';
import { HttpError } from '@/lib/http';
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
    { id: 'c1', name: '합성 하나', phone: '01000000001', memo: null, version: 1, active: true, smsOptOut: false },
    { id: 'c2', name: '합성 유선', phone: '0212345678', memo: null, version: 1, active: true, smsOptOut: true },
  ],
  visits: {},
  notes: {
    c1: [
      { id: 'n1', content: '첫 상담 방문', createdAt: '2026-10-28T04:25:00Z' },
      { id: 'n2', content: '건성·민감성 피부', createdAt: '2026-11-11T06:10:00Z' },
    ],
  },
});

const notesRegion = () => screen.findByRole('region', { name: '기록 사항' });

describe('고객 상세 — 기록 사항', () => {
  it('최신순으로 내용과 쓴 날짜·시각(서울)을 보이고, 정보 칸에는 특이사항이 없다', async () => {
    renderAt('/customers/c1', createMemoryCustomerApi(seed()));
    const items = within(await notesRegion()).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('건성·민감성 피부'),
      expect.stringContaining('첫 상담 방문'),
    ]);
    expect(items[0]).toHaveTextContent('11월 11일(수) 오후 3:10');
    expect(screen.getByRole('region', { name: '정보' })).not.toHaveTextContent('특이사항');
  });

  it('A에서 기록을 쓰다가 이미 본(캐시된) B로 바로 옮기면 초안이 따라오지 않고, 어느 고객에도 들어가지 않는다(#369 Codex P1)', async () => {
    const api = createMemoryCustomerApi(seed());
    const router = renderAt('/customers/c2', api);
    await screen.findByRole('heading', { name: '합성 유선' });
    await act(() => router.navigate('/customers/c1'));
    const region = await notesRegion();
    await userEvent.click(within(region).getByRole('button', { name: '+ 기록 추가' }));
    await userEvent.type(within(region).getByLabelText('새 기록'), 'A에게 쓰던 합성 기록');

    await act(() => router.navigate('/customers/c2'));
    expect(screen.getByRole('heading', { name: '합성 유선' })).toBeInTheDocument(); // 캐시로 바로 바뀜
    expect(screen.queryByLabelText('새 기록')).toBeNull();
    expect(screen.queryByDisplayValue('A에게 쓰던 합성 기록')).toBeNull();
    expect((await api.listNotes('c2')).items).toEqual([]);
    expect((await api.listNotes('c1')).items.map((n) => n.content)).not.toContain('A에게 쓰던 합성 기록');
  });

  it('[+ 추가]로 한 줄 쓰면 맨 위에 쌓이고, 빈 내용은 막는다', async () => {
    const api = createMemoryCustomerApi(seed());
    renderAt('/customers/c1', api);
    const region = await notesRegion();
    await userEvent.click(within(region).getByRole('button', { name: '+ 기록 추가' }));
    await userEvent.click(within(region).getByRole('button', { name: '저장' }));
    expect(within(region).getByRole('alert')).toHaveTextContent('내용을 적어 주세요');
    await userEvent.type(within(region).getByLabelText('새 기록'), '고주파 4단계 이하');
    await userEvent.click(within(region).getByRole('button', { name: '저장' }));
    expect(await within(region).findByText('고주파 4단계 이하')).toBeInTheDocument();
    expect(within(region).getAllByRole('listitem')[0]).toHaveTextContent('고주파 4단계 이하');
    expect((await api.listNotes('c1')).items[0]?.content).toBe('고주파 4단계 이하');
  });

  it('502·504처럼 결과를 모르는 실패 뒤 다시 저장하면 같은 키 — 두 번 쌓이지 않게(#108 리뷰)', async () => {
    const base = createMemoryCustomerApi(seed());
    const keys: (string | undefined)[] = [];
    let fail = 1;
    const api: CustomerApi = {
      ...base,
      addNote: async (id, content, o) => {
        keys.push(o?.idempotencyKey);
        if (fail-- > 0) throw new HttpError(502, 'BAD_GATEWAY');
        return base.addNote(id, content, o);
      },
    };
    renderAt('/customers/c1', api);
    const region = await notesRegion();
    await userEvent.click(within(region).getByRole('button', { name: '+ 기록 추가' }));
    await userEvent.type(within(region).getByLabelText('새 기록'), '합성 기록');
    await userEvent.click(within(region).getByRole('button', { name: '저장' }));
    expect(await within(region).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await userEvent.click(within(region).getByRole('button', { name: '저장' }));
    expect(await within(region).findByText('합성 기록')).toBeInTheDocument();
    expect(keys[1]).toBe(keys[0]);
  });

  it('머리에 기록 수 "N건"(더 있으면 "N건+")을 보이고, 추가하면 늘어난다(rev.3.1 시안 기록 사항 강조)', async () => {
    renderAt('/customers/c1', createMemoryCustomerApi(seed()));
    const region = await notesRegion();
    expect(await within(region).findByText('2건')).toBeInTheDocument();
    await userEvent.click(within(region).getByRole('button', { name: '+ 기록 추가' }));
    expect(within(region).getByLabelText('새 기록')).toHaveAttribute('placeholder', '시술 특이사항·압 세기·주의사항');
    await userEvent.type(within(region).getByLabelText('새 기록'), '합성 주의');
    await userEvent.click(within(region).getByRole('button', { name: '저장' }));
    expect(await within(region).findByText('3건')).toBeInTheDocument();
  });

  it('긴 기록은 처음엔 5줄만 보이고 [더 보기]로 펼치고 [접기]로 다시 접는다(정본 D-172), 짧은 기록에는 버튼이 없다', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `${i + 1}회 2026-0${(i % 9) + 1}-01 얼굴관리 50000`).join('\n');
    const data = seed();
    data.notes.c1 = [{ id: 'n3', content: long, createdAt: '2026-12-13T01:00:00Z' }, ...data.notes.c1];
    renderAt('/customers/c1', createMemoryCustomerApi(data));
    const region = await notesRegion();
    const text = await within(region).findByText(/1회 2026-01-01/);
    expect(text).toHaveClass('line-clamp-5');
    const more = within(region).getByRole('button', { name: '더 보기', expanded: false });
    await userEvent.setup().click(more);
    expect(text).not.toHaveClass('line-clamp-5');
    await userEvent.setup().click(within(region).getByRole('button', { name: '접기', expanded: true }));
    expect(text).toHaveClass('line-clamp-5');
    // 짧은 기록 2건은 접을 것이 없다 — 펼침 버튼은 긴 기록 하나뿐
    expect(within(region).getAllByRole('button', { name: /더 보기|접기/ })).toHaveLength(1);
  });

  it('줄바꿈 없는 기록이 처음엔 5줄 안이어도, 창이 좁아져 넘치면 그때 [더 보기]가 생긴다(정본 D-172)', async () => {
    // jsdom에는 화면 배치가 없어 너비 변화를 흉내 낸다: 높이를 바꾸고 크기 관찰자를 부른다.
    let resized: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb; } observe() {} disconnect() {} });
    let scrollHeight = 100;
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeight);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    try {
      const data = seed();
      data.notes.c1 = [{ id: 'n4', content: '합성 긴 문단 '.repeat(20).trim(), createdAt: '2026-12-13T01:00:00Z' }, ...data.notes.c1];
      renderAt('/customers/c1', createMemoryCustomerApi(data));
      const region = await notesRegion();
      await within(region).findByText(/합성 긴 문단/);
      expect(within(region).queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
      scrollHeight = 180; // 창이 좁아져 감긴 줄이 5줄을 넘었다
      act(() => resized?.());
      expect(within(region).getByRole('button', { name: '더 보기', expanded: false })).toBeInTheDocument();
    } finally {
      height.mockRestore(); client.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('기록이 없으면 안내', async () => {
    renderAt('/customers/c2', createMemoryCustomerApi(seed()));
    expect(within(await notesRegion()).getByText('아직 기록이 없어요')).toBeInTheDocument();
  });
});

describe('고객 상세 — 수신 거부·배지', () => {
  it('켤 때는 확인을 받고(그만두면 그대로), 켜면 "수신 거부 고객" 배지', async () => {
    const api = createMemoryCustomerApi(seed());
    renderAt('/customers/c1', api);
    const toggle = await screen.findByRole('switch', { name: '문자 수신 거부' });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('예약된 안내 문자가 취소돼요');
    await userEvent.click(within(dialog).getByRole('button', { name: '그만두기' }));
    expect((await api.get('c1'))?.smsOptOut).toBe(false);

    await userEvent.click(screen.getByRole('switch', { name: '문자 수신 거부' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '수신 거부 켜기' }));
    expect(await screen.findByText('수신 거부 고객')).toBeInTheDocument();
    expect((await api.get('c1'))?.smsOptOut).toBe(true);
  });

  it('끌 때는 확인 없이 바로, 배지가 사라진다', async () => {
    const api = createMemoryCustomerApi(seed());
    renderAt('/customers/c2', api);
    expect(await screen.findByText('수신 거부 고객')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: '문자 수신 거부' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await screen.findByRole('switch', { name: '문자 수신 거부', checked: false });
    expect(screen.queryByText('수신 거부 고객')).not.toBeInTheDocument();
    expect((await api.get('c2'))?.smsOptOut).toBe(false);
  });

  it('유선번호면 "문자 수신 불가 번호", 휴대폰이면 없음', async () => {
    renderAt('/customers/c2', createMemoryCustomerApi(seed()));
    expect(await screen.findByText('문자 수신 불가 번호')).toBeInTheDocument();
  });

  it('휴대폰 고객에게는 수신 불가 배지가 없다', async () => {
    renderAt('/customers/c1', createMemoryCustomerApi(seed()));
    await notesRegion();
    expect(screen.queryByText('문자 수신 불가 번호')).not.toBeInTheDocument();
  });
});
