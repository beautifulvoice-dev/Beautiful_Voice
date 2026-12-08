// 카드 수락 예약 24시간 되돌리기 웹(D-118·M13-R2·ST-M13-5, 설계 24 §8): 홈 띠, /home/recent, 확인 창, 경고·거절 안내,
// 결과를 모르면 같은 키, 예약 카드 수락 뒤 띠 바로 갱신, 실제 API 어댑터의 요청 모양. 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import { createMemoryCalendarApi } from '@/features/calendar/api';
import { seedDesignScene } from '@/features/calendar/mockData';
import { createHttpRevertApi, type RevertApi } from '@/features/calendar/revert';
import { createMockRevert, seedRevertible, type RevertSeed } from '@/features/calendar/revertMock';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { createHttp } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { RecentBookingsBanner, RecentBookingsPage } from '@/pages/home/RecentBookings';

const revertApi = (seed: RevertSeed[] = seedRevertible()) => createMockRevert(seed);
const renderPage = (api: RevertApi) => render(<MemoryRouter><RecentBookingsPage api={api} /></MemoryRouter>);
const list = () => screen.findByRole('list', { name: '되돌릴 수 있는 예약' });

async function confirmRevert(name: RegExp) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name }));
  const dialog = await screen.findByRole('alertdialog');
  await user.click(within(dialog).getByRole('button', { name: '되돌리기' }));
  return { user, dialog };
}

describe('홈 띠', () => {
  const banner = (api: RevertApi | null) => render(<MemoryRouter><RecentBookingsBanner api={api} /></MemoryRouter>);

  it('미연결·0건이면 없고, 있으면 "최근 등록한 예약 N건 · 보기"로 /home/recent에 간다', async () => {
    const { unmount } = banner(null);
    expect(screen.queryByText(/최근 등록한 예약/)).not.toBeInTheDocument();
    unmount();
    const empty = banner(revertApi([]));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/최근 등록한 예약/)).not.toBeInTheDocument();
    empty.unmount();
    banner(revertApi());
    expect(await screen.findByRole('link', { name: '최근 등록한 예약 2건 · 보기' })).toHaveAttribute('href', '/home/recent');
  });

  it('새로 읽기가 실패하면 마지막 건수를 두고 알린다', async () => {
    const api = revertApi();
    banner(api);
    await screen.findByRole('link', { name: /2건/ });
    vi.spyOn(api, 'listRevertible').mockRejectedValue(new Error('network'));
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByText(/최신 건수를 불러오지 못했어요/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /2건/ })).toBeInTheDocument();
  });

  it('예약 카드를 수락하면 10초를 기다리지 않고 띠를 다시 읽는다', async () => {
    const calendar = createMemoryCalendarApi(seedDesignScene('2026-11-30'));
    const cards = createMockCards(() => calendar, seedHomeCards('2026-12-07'));
    const recent = revertApi();
    const reads = vi.spyOn(recent, 'listRevertible');
    const user = userEvent.setup();
    render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} contacts={null} recent={recent} /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: /최근 등록한 예약 2건/ })).toBeInTheDocument();
    const before = reads.mock.calls.length;
    await user.click(await screen.findByRole('button', { name: /고객K/ }));
    await user.click(within(await screen.findByRole('complementary', { name: '예약 카드 상세' })).getByRole('button', { name: '수락' }));
    expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    // 수락에는 3초 실행 취소가 없다(D-118 — [치우기]에만).
    expect(screen.queryByRole('button', { name: '실행 취소' })).not.toBeInTheDocument();
  });
});

describe('/home/recent', () => {
  it('기한이 늦은 순, 시각·손님·메뉴(없으면 "메뉴 비어 있음")·기한을 보인다', async () => {
    renderPage(revertApi());
    const rows = within(await list()).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/고객B · 메뉴 비어 있음 · (오늘|내일) \d{2}:\d{2}까지되돌리기$/),
      expect.stringMatching(/고객C · QA 얼굴 관리 · (오늘|내일) \d{2}:\d{2}까지되돌리기$/),
    ]);
  });

  it('웹 시계로 기한이 지난 줄은 버튼을 숨긴다(판정은 서버)', async () => {
    const [b] = seedRevertible();
    renderPage(createMockRevert([{ ...b!, revertibleUntil: new Date(Date.now() - 1000).toISOString() }], () => 0));
    const row = within(await list()).getByRole('listitem');
    expect(within(row).queryByRole('button', { name: /되돌리기/ })).not.toBeInTheDocument();
  });

  it('확인 창을 거쳐 되돌리면 경고별 안내를 보이고 목록에서 빠진다', async () => {
    renderPage(revertApi());
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /고객B 님 예약 되돌리기/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/고객B 님 예약을 되돌릴까요\?/)).toBeInTheDocument();
    expect(within(dialog).getByText(/보내기 전인 안내 문자는 취소돼요/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    await confirmRevert(/고객B 님 예약 되돌리기/);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/고객B 님 예약을 되돌렸어요\./);
    expect(status).toHaveTextContent('보내기 전이던 안내 문자도 취소했어요.');
    expect(status).toHaveTextContent('취소 문자를 보낼지 홈 카드에서 골라 주세요.');
    await waitFor(() => expect(screen.queryByText(/고객B ·/)).not.toBeInTheDocument());
    expect(screen.getByText(/고객C ·/)).toBeInTheDocument();
  });

  it('등록 뒤 바뀐 예약은 서버 거절 문구를 보이고 목록을 다시 읽는다', async () => {
    const [b] = seedRevertible();
    const api = createMockRevert([{ ...b!, blocked: 'TARGET_CHANGED' }]);
    vi.spyOn(api, 'listRevertible').mockResolvedValue({ items: [b!], nextCursor: null });
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('alert')).toHaveTextContent('등록 뒤 손님·시간이 바뀌어 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.');
    expect(api.listRevertible).toHaveBeenCalledTimes(2);
  });

  it('결과를 모르면 다시 눌렀을 때 같은 키로 보낸다(한 번만 처리)', async () => {
    const api = revertApi();
    const real = api.revert.bind(api);
    const revert = vi.spyOn(api, 'revert').mockResolvedValueOnce({ ok: false, reason: 'UNKNOWN' }).mockImplementation(real);
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('alert')).toHaveTextContent('결과를 확인하지 못했어요. 다시 눌러 주세요.');
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('status')).toHaveTextContent(/되돌렸어요/);
    expect(revert.mock.calls[1]![2]).toBe(revert.mock.calls[0]![2]);
  });
});

describe('가짜 저장소 규칙', () => {
  it('한 번만: 같은 키는 처음 결과, 낡은 version은 VERSION_CONFLICT, 다시 읽은 version은 NO_CHANGE', async () => {
    const api = revertApi();
    const [b] = seedRevertible();
    const first = await api.revert(b!.id, 1, 'k1');
    expect(first.ok).toBe(true);
    expect(await api.revert(b!.id, 1, 'k1')).toEqual(first);
    expect(await api.revert(b!.id, 1, 'k2')).toEqual({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(await api.revert(b!.id, 2, 'k3')).toEqual({ ok: false, reason: 'NO_CHANGE' });
  });
});

describe('실제 API 어댑터', () => {
  it('목록은 revertible=true로 읽고, 되돌리기는 PATCH {version, status:"voided"} + Idempotency-Key, UNDO_BLOCKED는 사유로', async () => {
    const [seed] = seedRevertible();
    const calls: { url: string; init: RequestInit }[] = [];
    const json = (status: number, body: unknown, envelope = true) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': envelope ? 'application/vnd.beautifulvoice.envelope+json' : 'application/json' },
    });
    const replies = [
      json(200, { success: true, data: { appointments: [{ ...seed, status: 'scheduled' }], nextCursor: null }, error: null }, false),
      json(200, { success: true, data: { appointment: { id: 'a' }, warnings: [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [] }] }, error: null }),
      json(409, { success: false, data: null, error: { code: 'UNDO_BLOCKED', message: '…', details: { reason: 'EXPIRED', revertibleUntil: '2026-12-09T00:00:00.000Z' } } }),
    ];
    const api = createHttpRevertApi(createHttp(async (url, init) => { calls.push({ url, init }); return replies.shift()!; }));
    const page = await api.listRevertible();
    expect(calls[0]!.url).toBe('/api/appointments?revertible=true&limit=100');
    expect(page.items[0]).toMatchObject({ customerName: '고객B', revertibleUntil: seed!.revertibleUntil });
    expect(await api.revert('a', 3, 'key-1')).toEqual({ ok: true, warnings: [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [] }] });
    expect(calls[1]!.init.method).toBe('PATCH');
    expect(calls[1]!.url).toBe('/api/appointments/a');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ version: 3, status: 'voided' });
    expect((calls[1]!.init.headers as Record<string, string>)['Idempotency-Key']).toBe('key-1');
    expect(await api.revert('a', 3, 'key-2')).toEqual({ ok: false, reason: 'EXPIRED' });
  });
});
