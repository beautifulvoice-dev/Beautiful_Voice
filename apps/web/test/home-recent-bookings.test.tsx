// 카드 수락 예약 24시간 되돌리기 웹(D-118·M13-R2·ST-M13-5, 설계 24 §8): 홈 띠, /home/recent, 확인 창, 경고·거절 안내,
// 결과를 모르면 창을 연 채 같은 키, 예약 카드 수락 뒤 띠 바로 갱신. 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import { SessionProvider } from '@/features/auth/session';
import { createMemoryCalendarApi } from '@/features/calendar/api';
import { seedDesignScene } from '@/features/calendar/mockData';
import { REVERT_REJECT_TEXT, type RevertApi } from '@/features/calendar/revert';
import { createHttpRevert } from '@/features/calendar/revertHttp';
import { createMockRevert, seedRevertible, type RevertSeed } from '@/features/calendar/revertMock';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { createHttp, type Fetcher } from '@/lib/http';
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

  it('처음 읽기가 실패하면 실패 안내와 [다시 시도]를 보이고, 다시 시도하면 띠가 나온다', async () => {
    const api = revertApi();
    vi.spyOn(api, 'listRevertible').mockRejectedValueOnce(new Error('network'));
    banner(api);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('최근 등록한 예약을 불러오지 못했어요.');
    await userEvent.setup().click(within(status).getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('link', { name: '최근 등록한 예약 2건 · 보기' })).toBeInTheDocument();
  });

  it('새로 읽기가 실패하면 마지막 건수를 두고 옆에 [다시 시도]를 보인다', async () => {
    const api = revertApi();
    banner(api);
    await screen.findByRole('link', { name: /2건/ });
    vi.spyOn(api, 'listRevertible').mockRejectedValue(new Error('network'));
    window.dispatchEvent(new Event('focus'));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('최신 건수를 불러오지 못했어요.');
    expect(within(status).getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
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
    expect(within(dialog).getByText(/보내기 전인 안내 문자는 취소돼요\. 안내 문자\(확정·사전 안내\)를 이미 받았으면/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    await confirmRevert(/고객B 님 예약 되돌리기/);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/고객B 님 예약을 되돌렸어요\./);
    expect(status).toHaveTextContent('보내기 전이던 안내 문자도 취소했어요.');
    expect(status).toHaveTextContent('손님은 안내 문자를 이미 받았어요. 취소 문자를 보낼지 홈 카드에서 골라 주세요.');
    await waitFor(() => expect(screen.queryByText(/고객B ·/)).not.toBeInTheDocument());
    expect(screen.getByText(/고객C ·/)).toBeInTheDocument();
  });

  it('등록 뒤 바뀐 예약은 서버 거절 문구를 보이고 목록을 다시 읽는다', async () => {
    const [b] = seedRevertible();
    const api = createMockRevert([{ ...b!, blocked: 'TARGET_CHANGED' }]);
    vi.spyOn(api, 'listRevertible').mockResolvedValue({ items: [b!], nextCursor: null });
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('alert')).toHaveTextContent('등록 뒤 손님·시각·시술·정리 시간·담당자·상태가 바뀌어 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.');
    expect(api.listRevertible).toHaveBeenCalledTimes(2);
  });

  it('결과를 모르면 확인 창을 연 채 안에서 알리고, 다시 누르면 같은 키로 보낸다(한 번만 처리)', async () => {
    const api = revertApi();
    const real = api.revert.bind(api);
    const revert = vi.spyOn(api, 'revert').mockResolvedValueOnce({ ok: false, reason: 'UNKNOWN' }).mockImplementation(real);
    renderPage(api);
    const { user, dialog } = await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('결과를 확인하지 못했어요. 다시 눌러 주세요.');
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    await user.click(within(dialog).getByRole('button', { name: '되돌리기' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/되돌렸어요/);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(revert).toHaveBeenCalledTimes(2);
    expect(revert.mock.calls[1]![2]).toBe(revert.mock.calls[0]![2]);
  });

  it('되돌리는 중에는 확인 버튼을 다시 눌러도 한 번만 보낸다', async () => {
    const api = revertApi();
    let finish!: () => void;
    const real = api.revert.bind(api);
    const revert = vi.spyOn(api, 'revert').mockImplementation(async (...args) => {
      await new Promise<void>((r) => { finish = r; });
      return real(...args);
    });
    renderPage(api);
    const { user, dialog } = await confirmRevert(/고객B 님 예약 되돌리기/);
    await user.click(within(dialog).getByRole('button', { name: '되돌리기' })).catch(() => undefined);
    finish();
    expect(await screen.findByRole('status')).toHaveTextContent(/되돌렸어요/);
    expect(revert).toHaveBeenCalledTimes(1);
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

describe('실제 API(fetch 흉내)', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const reply = (status: number, body: unknown, type = ENVELOPE) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': type } });
  const ok = (data: unknown, type?: string) => reply(200, { success: true, data, error: null }, type);
  const fail = (status: number, code: string, details: unknown = {}) => reply(status, { success: false, data: null, error: { code, message: '서버 문구', details } });
  const [B] = seedRevertible();
  const rows = (...items: unknown[]) => ok({ appointments: items, nextCursor: null }, 'application/json');

  /** GET은 lists를 차례로(마지막은 되풀이), PATCH는 patch를 차례로 답한다. Error는 연결 끊김. */
  function server(lists: (Response | Error)[], patch: (Response | Error)[] = []) {
    const sent: { url: string; method: string; headers: Record<string, string>; body?: unknown }[] = [];
    const fetcher: Fetcher = async (url, init) => {
      sent.push({ url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined });
      const queue = init.method === 'PATCH' ? patch : lists;
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      return next.clone();
    };
    return { api: createHttpRevert(createHttp(fetcher)), sent, patches: () => sent.filter(({ method }) => method === 'PATCH') };
  }

  it('목록: 되돌리기 조회 주소로 읽고, 다음 쪽은 서버 커서로 읽는다', async () => {
    const { api, sent } = server([ok({ appointments: [B], nextCursor: 'c2' }, 'application/json'), rows()]);
    expect(await api.listRevertible()).toEqual({ items: [B], nextCursor: 'c2' });
    expect(await api.listRevertible('c2')).toEqual({ items: [], nextCursor: null });
    expect(sent.map(({ url }) => url)).toEqual(['/api/appointments?revertible=true&limit=100', '/api/appointments?revertible=true&cursor=c2&limit=100']);
  });

  it('되돌리기: PATCH { version, status: voided }와 Idempotency-Key를 보내고, 경고 안내를 보인 뒤 목록을 다시 읽는다', async () => {
    const warnings = [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: ['sms-1'] }, { code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: ['sms-2'] },
      { code: 'CANCEL_SMS_CARD_CREATED', relatedIds: ['card-1'] }];
    const { api, sent, patches } = server([rows(B), rows()], [ok({ appointment: { ...B, status: 'voided', version: 2 }, warnings })]);
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('보내기 전이던 안내 문자도 취소했어요.');
    expect(status).toHaveTextContent('취소 문자를 보낼지 홈 카드에서 골라 주세요.');
    expect(status).toHaveTextContent('손님은 안내 문자를 이미 받았어요. 필요하면 직접 알려 주세요.');
    const [patch] = patches();
    expect(patch).toMatchObject({ url: `/api/appointments/${B!.id}`, body: { version: 1, status: 'voided' } });
    expect(patch!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(patch!.headers.Accept).toContain(ENVELOPE);
    expect(await screen.findByText('되돌릴 수 있는 예약이 없어요')).toBeInTheDocument();
    expect(sent.at(-1)!.method).toBe('GET');
  });

  it.each([
    ['UNDO_BLOCKED', { reason: 'EXPIRED', revertibleUntil: B!.revertibleUntil }, REVERT_REJECT_TEXT.EXPIRED],
    ['UNDO_BLOCKED', { reason: 'TARGET_CHANGED' }, REVERT_REJECT_TEXT.TARGET_CHANGED],
    ['UNDO_BLOCKED', { reason: 'NOT_REVERTIBLE' }, REVERT_REJECT_TEXT.NOT_REVERTIBLE],
    ['VERSION_CONFLICT', { currentVersion: 2 }, REVERT_REJECT_TEXT.VERSION_CONFLICT],
    ['NO_CHANGE', {}, REVERT_REJECT_TEXT.NO_CHANGE],
  ])('409 %s %j → 사유 문구를 보이고 목록을 다시 읽는다', async (code, details, text) => {
    const { api, sent } = server([rows(B)], [fail(409, code, details)]);
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    await waitFor(() => expect(sent.at(-1)!.method).toBe('GET'));
  });

  it('서버가 되돌리기를 아직 닫아 둔 동안(422 status INVALID_STATUS)에도 화면이 멈추지 않고 실패를 알린다', async () => {
    const { api } = server([rows(B)], [fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'status', code: 'INVALID_STATUS' }] })]);
    renderPage(api);
    await confirmRevert(/고객B 님 예약 되돌리기/);
    expect(await screen.findByRole('alert')).toHaveTextContent(REVERT_REJECT_TEXT.FAILED);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /고객B 님 예약 되돌리기/ })).toBeInTheDocument();
  });

  it('응답을 못 받았거나 5xx면 결과 모름 — 다시 누르면 같은 키로 보낸다. 404·401도 사유로 바꾼다', async () => {
    const { api, patches } = server([rows(B)], [new TypeError('offline'), fail(503, 'UNAVAILABLE'), fail(404, 'NOT_FOUND'), fail(401, 'UNAUTHENTICATED')]);
    for (const reason of ['UNKNOWN', 'UNKNOWN', 'NOT_FOUND', 'UNAUTHENTICATED']) {
      expect(await api.revert(B!.id, 1, 'key-1')).toEqual({ ok: false, reason });
    }
    expect(patches().map(({ headers }) => headers['Idempotency-Key'])).toEqual(Array(4).fill('key-1'));
  });

  it('목록을 못 읽으면 오류와 [다시 시도]를 보이고, 다시 시도하면 목록이 나온다', async () => {
    const { api } = server([fail(503, 'UNAVAILABLE'), rows(B)]);
    renderPage(api);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('불러오지 못했어요');
    await userEvent.setup().click(within(alert).getByRole('button', { name: '다시 시도' }));
    expect(await within(await list()).findByText(/고객B/)).toBeInTheDocument();
  });

  describe('창구 고르기', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('로그인한 매장이면 띠가 서버 목록을 읽고, 세션이 없으면 요청하지 않는다', async () => {
      const fetch = vi.fn<(url: string) => Promise<Response>>(async () => rows(B));
      vi.stubGlobal('fetch', fetch);
      const { unmount } = render(<MemoryRouter><RecentBookingsBanner /></MemoryRouter>);
      await new Promise((r) => setTimeout(r, 0));
      expect(fetch).not.toHaveBeenCalled();
      unmount();
      render(<MemoryRouter><SessionProvider value={{ shopId: 'shop-1' }}><RecentBookingsBanner /></SessionProvider></MemoryRouter>);
      expect(await screen.findByRole('link', { name: '최근 등록한 예약 1건 · 보기' })).toBeInTheDocument();
      expect(fetch.mock.calls[0]![0]).toBe('/api/appointments?revertible=true&limit=100');
    });
  });
});
