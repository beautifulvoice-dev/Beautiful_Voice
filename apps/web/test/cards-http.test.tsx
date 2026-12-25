// F01-c 예약·문의 카드 실제 API(S05 계약): 목록 읽기, 미리 보기·빈 칸 확인, 수락·문의 완료·치우기 요청 모양, 오류 코드, 홈 화면 연결과 수락 실패·부분 실패 안내. fetch를 흉내 낸다. 합성 데이터만.
import type { BookingAccepted, BookingCard, BookingCancelCard, BookingChangeCard, CardTarget, InquiryCard } from '@bv/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createHttpActionsApi } from '@/features/actions/httpApi';
import { acceptRejectText, confirmationSmsText } from '@/features/cards/api';
import { createHttpCardsApi } from '@/features/cards/httpApi';
import { createHttp, HttpError, NetworkError, type Fetcher } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';

interface Sent { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data, error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });
const fail = (status: number, code: string, details: unknown = {}) => new Response(
  JSON.stringify({ success: false, data: null, error: { code, message: '서버 문구', details } }), { status, headers: { 'Content-Type': ENVELOPE } });

const clean = { kind: 'booking_registration', blanks: [] as string[], warnings: [], confirmationSms: { willSend: true, reason: null as string | null, scheduledAt: null } };
/** 요청마다 handler가 답을 새로 만든다(Response 본문은 한 번만 읽힌다). Error를 돌려주면 연결 끊김. 수락 미리 보기(/preview)는 preview가 답한다. */
function serve(handler: (request: Sent) => Response | Error, preview: (request: Sent) => Response | Error = () => ok(clean)) {
  const sent: Sent[] = [];
  const fetcher: Fetcher = async (url, init) => {
    // 상세를 열 때 읽는 근거 원문은 따로 시험한다 — 다른 시험의 요청 목록에 섞지 않는다.
    if (url.endsWith('/evidence')) return ok({ evidence: [] });
    const request = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined };
    sent.push(request);
    const reply = url.endsWith('/preview') ? preview(request) : handler(request);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const http = createHttp(fetcher);
  return { sent, cards: createHttpCardsApi(http), actions: createHttpActionsApi(http), writes: () => sent.filter(({ method, url }) => method === 'POST' && !url.endsWith('/preview')) };
}

const base = { status: 'pending', channel: 'sms', receivedAt: '2026-12-09T00:00:00Z', expiresAt: '2026-12-10T06:00:00Z', customerDeclined: false } as const;
const booking: BookingCard = { ...base, nameMismatch: null, id: 'b1', kind: 'booking_registration', cardVersion: 2, summary: '내일 오후 3시에 예약하고 싶어요',
  customer: { id: null, name: '고객K', phone: '01000000201', hidden: false }, startAt: '2026-12-10T06:00:00Z', durationMin: null,
  menu: { id: 'm1', name: '수분 관리' }, timeCheck: null, warnings: [], quickAcceptable: false, menuCheck: false, menuText: null, pastVisit: false };
const inquiry: InquiryCard = { ...base, id: 'q1', kind: 'inquiry', cardVersion: 1, summary: '토요일 오후 되나요',
  customer: { id: null, name: '고객N', phone: '01000000205', hidden: false }, askedStartAt: null, suggestedReply: 'other_time', relayed: false };
const accepted: BookingAccepted = { kind: 'booking_registration', outcome: 'accepted', result: 'as_is', editedFields: [], appointmentId: 'a1', appointmentVersion: 1, customerId: 'c1',
  startAt: booking.startAt!, warnings: [], confirmationSms: { willSend: true, reason: null, scheduledAt: null } };
const request = { cardVersion: 2, changes: { customerPhone: '01000000299' } };

describe('예약·문의 카드 HTTP 어댑터', () => {
  it('수락은 /accept에 손댄 칸·버전·acceptSurface web을 보내고 Idempotency-Key를 붙인다. 다시 보내도 본문·키가 같다', async () => {
    const { cards, sent } = serve(() => ok(accepted));
    expect(await cards.accept('b1', request, 'key-1')).toMatchObject({ outcome: 'accepted', startAt: booking.startAt, warnings: [] });
    await cards.accept('b1', request, 'key-1');
    expect(sent[0]).toMatchObject({ url: '/api/actions/b1/accept', method: 'POST',
      body: { cardVersion: 2, changes: { customerPhone: '01000000299' }, acceptSurface: 'web' } });
    expect(sent[0]!.headers['Idempotency-Key']).toBe('key-1');
    expect(sent[0]!.headers.Accept?.startsWith(ENVELOPE)).toBe(true);
    expect(sent[1]).toEqual(sent[0]);
  });

  it('근거 원문은 카드 하나의 /evidence에서 읽는다. 목록이 없는 본문은 실패로 본다', async () => {
    const urls: string[] = [];
    const items = [{ id: 'i1', channel: 'sms', direction: 'inbound', occurredAt: '2026-12-09T00:00:00Z', text: '합성 원문' }];
    const http = (data: unknown) => createHttpCardsApi(createHttp(async (url) => { urls.push(url); return ok(data); }));
    expect(await http({ evidence: items }).evidence('b1')).toEqual(items);
    expect(urls).toEqual(['/api/actions/b1/evidence']);
    await expect(http({ items }).evidence('b1')).rejects.toBeInstanceOf(NetworkError);
  });

  it('미리 보기는 /preview에 손댄 칸·버전만 키 없이 보낸다. 미리 보기가 아닌 본문은 실패로 본다', async () => {
    const { cards, sent } = serve(() => ok(accepted), () => ok({ ...clean, blanks: ['menu'] }));
    expect(await cards.preview('b1', request)).toMatchObject({ blanks: ['menu'], warnings: [] });
    expect(sent[0]).toMatchObject({ url: '/api/actions/b1/preview', method: 'POST', body: request });
    expect(sent[0]!.headers['Idempotency-Key']).toBeUndefined();
    await expect(serve(() => ok(accepted), () => ok(accepted)).cards.preview('b1', request)).rejects.toBeInstanceOf(NetworkError);
  });

  it('문의 완료는 /reply, 치우기는 /dismiss(mode soft)에 카드 버전과 키를 보낸다', async () => {
    const { cards, sent } = serve(() => ok({ status: 'resolved' }));
    await cards.complete('q1', 1, 'key-2');
    await cards.dismiss('b1', 2, 'key-3');
    await cards.dismiss('b2', 4, 'key-4', 'wrong_content');
    expect(sent.map(({ url, body, headers }) => [url, body, headers['Idempotency-Key']])).toEqual([
      ['/api/actions/q1/reply', { cardVersion: 1 }, 'key-2'],
      ['/api/actions/b1/dismiss', { mode: 'soft', cardVersion: 2 }, 'key-3'],
      ['/api/actions/b2/dismiss', { mode: 'soft', cardVersion: 4, reason: 'wrong_content' }, 'key-4'],
    ]);
  });

  it.each([
    [422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'REQUIRED' }] }],
    [422, 'BLANKS_UNCONFIRMED', { fields: ['menu'] }],
    [422, 'IDEMPOTENCY_KEY_REUSED', {}],
    [409, 'VERSION_CONFLICT', { currentVersion: 3 }],
    [409, 'INVALID_TRANSITION', { reason: 'WRONG_KIND' }],
    [409, 'CARD_EXPIRED', {}],
    [404, 'NOT_FOUND', {}],
  ])('서버 거절 %i %s는 코드·details를 바꾸지 않고 던진다', async (status, code, details) => {
    const { cards } = serve(() => fail(status, code, details));
    await expect(cards.accept('b1', request, 'k')).rejects.toEqual(new HttpError(status, code, details));
    await expect(cards.complete('q1', 1, 'k')).rejects.toEqual(new HttpError(status, code, details));
  });

  it('연결 끊김과 수락 결과가 아닌 성공 본문은 결과 모름(NetworkError)이다', async () => {
    await expect(serve(() => new TypeError('offline')).cards.accept('b1', request, 'k')).rejects.toBeInstanceOf(NetworkError);
    await expect(serve(() => ok({ status: 'resolved' })).cards.accept('b1', request, 'k')).rejects.toBeInstanceOf(NetworkError);
    await expect(serve(() => ok({ ...accepted, confirmationSms: undefined })).cards.accept('b1', request, 'k')).rejects.toBeInstanceOf(NetworkError);
  });
});

describe('홈 — 실제 API로 읽은 예약·문의 카드', () => {
  const home = (server: ReturnType<typeof serve>) => {
    render(<MemoryRouter><CompletionHomePreview api={server.actions} cards={server.cards} contacts={null} /></MemoryRouter>);
    return userEvent.setup();
  };
  const row = (name: RegExp) => screen.findByRole('button', { name });

  it('대기 목록의 예약·문의 카드를 보이고, 수락하면 서버에 보낸 뒤 안내하고 목록을 다시 읽는다', async () => {
    // 취소 문자 카드(D-143)도 같은 목록으로 온다.
    const cancelSms = { id: 'x2', kind: 'booking_revert_sms', status: 'pending', cardVersion: 1, expiresAt: '2026-12-10T02:00:00Z', customer: { name: '고객Y' }, appointment: { id: 'a9', startAt: '2026-12-10T02:00:00Z' }, smsText: '가짜 문구' };
    let pending: unknown[] = [booking, cancelSms, inquiry];
    const server = serve(({ method }) => {
      if (method === 'GET') return ok({ actions: pending, nextCursor: null });
      pending = [inquiry];
      return ok(accepted);
    });
    const user = home(server);
    expect(await row(/문의.*고객N/)).toBeInTheDocument();
    expect(await row(/취소 문자.*고객Y/)).toBeInTheDocument();
    await user.click(await row(/예약.*고객K/));
    expect(server.writes()).toEqual([]); // 열어 보기만으로는 쓰지 않는다(ST-M5-4)
    await user.click(screen.getByRole('button', { name: '수락' }));
    expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
    expect(server.writes()).toMatchObject([{ url: '/api/actions/b1/accept', body: { cardVersion: 2, changes: {}, acceptSurface: 'web' } }]);
    expect(screen.queryByRole('button', { name: /고객K/ })).not.toBeInTheDocument();
  });

  it.each([
    [{ willSend: true, reason: null, scheduledAt: null }, '취소 문자를 보냈어요.'],
    [{ willSend: false, reason: 'original_not_sent', scheduledAt: null }, '손님에게 나간 문자가 없어서 취소 문자는 보내지 않았어요.'],
    [{ willSend: false, reason: 'opted_out', scheduledAt: null }, '취소 문자를 보낼 수 없어요. 손님에게 직접 알려 주세요.'],
  ])('취소 문자 카드 [수락]은 /accept에 빈 changes로 보내고 결과를 알린다 (%o)', async (confirmationSms, text) => {
    const cancelSms = { id: 'x2', kind: 'booking_revert_sms', status: 'pending', cardVersion: 3, expiresAt: '2026-12-10T02:00:00Z', customer: { name: '고객Y' }, appointment: { id: 'a9', startAt: '2026-12-10T02:00:00Z' }, smsText: '가짜 문구' };
    let pending: unknown[] = [cancelSms];
    const server = serve(({ method }) => {
      if (method === 'GET') return ok({ actions: pending, nextCursor: null });
      pending = [];
      return ok({ kind: 'booking_revert_sms', outcome: 'accepted', confirmationSms });
    });
    const user = home(server);
    await user.click(await row(/취소 문자.*고객Y/));
    expect(server.writes()).toEqual([]);
    await user.click(screen.getByRole('button', { name: '수락' }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(server.writes()).toMatchObject([{ url: '/api/actions/x2/accept', body: { cardVersion: 3, changes: {}, acceptSurface: 'web' } }]);
  });

  // D-186: 네이버 요청 시각을 고쳐 수락해 확정 문자를 보류한 카드. [네이버에서 확정했어요] = /accept, [치우기] = /dismiss.
  const naverFollowUp = { id: 'n1', kind: 'follow_up', reason: 'naver_time_mismatch', status: 'pending', cardVersion: 1, summary: '네이버에서 시각을 맞춰 주세요',
    receivedAt: '2026-12-09T00:00:00Z', customer: { name: '고객W' }, appointment: { id: 'a7', startAt: '2026-12-10T08:00:00Z' },
    requestedStartAt: '2026-12-10T06:00:00Z', smsHeld: true };
  it('네이버 후속 조치 카드 [네이버에서 확정했어요]는 /accept에 빈 changes로 보내고 확정 문자 결과를 알린다', async () => {
    let pending: unknown[] = [naverFollowUp];
    const server = serve(({ method }) => {
      if (method === 'GET') return ok({ actions: pending, nextCursor: null });
      pending = [];
      return ok({ kind: 'follow_up', outcome: 'accepted', confirmationSms: { willSend: true, reason: null, scheduledAt: null } });
    });
    const user = home(server);
    await user.click(await row(/네이버.*고객W.*네이버에서 시각을 맞춰 주세요/));
    expect(screen.getByText('손님 요청')).toBeInTheDocument();
    expect(server.writes()).toEqual([]);
    await user.click(screen.getByRole('button', { name: '네이버에서 확정했어요' }));
    expect(await screen.findByText('확정 문자를 보냈어요.')).toBeInTheDocument();
    expect(server.writes()).toMatchObject([{ url: '/api/actions/n1/accept', body: { cardVersion: 1, changes: {}, acceptSurface: 'web' } }]);
  });

  it('네이버 반영 실패 카드(D-179)는 예약 시각만 보이고, [네이버에서 확정했어요]의 못 보낸 결과를 알린다', async () => {
    const failed = { ...naverFollowUp, id: 'n2', reason: 'naver_apply_failed', summary: '네이버 반영 실패 — 네이버에서 직접 확정해 주세요' };
    const server = serve(({ method }) => method === 'GET' ? ok({ actions: [failed], nextCursor: null })
      : ok({ kind: 'follow_up', outcome: 'accepted', confirmationSms: { willSend: false, reason: 'opted_out', scheduledAt: null } }));
    const user = home(server);
    await user.click(await row(/고객W.*네이버 반영 실패/));
    expect(screen.getByText('네이버에 확정하지 못했어요. 네이버에서 직접 확정한 뒤 눌러 주세요. 그때 확정 문자를 보내요.')).toBeInTheDocument();
    expect(screen.getByText('예약')).toBeInTheDocument();
    expect(screen.queryByText('손님 요청')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '네이버에서 확정했어요' }));
    expect(await screen.findByText('확인했어요. 확정 문자는 보낼 수 없어요. 손님에게 직접 알려 주세요.')).toBeInTheDocument();
    expect(server.writes()).toMatchObject([{ url: '/api/actions/n2/accept', body: { cardVersion: 1, changes: {}, acceptSurface: 'web' } }]);
  });

  it('네이버 요청 수락의 확정 문자 한 줄은 보류 이유별로 다르다(D-186·D-179)', () => {
    expect(confirmationSmsText({ willSend: false, reason: 'naver_time_mismatch', scheduledAt: null })).toBe('시각을 고쳐서 확정 문자는 네이버에서 시각을 맞춘 뒤 보내요.');
    expect(confirmationSmsText({ willSend: false, reason: 'naver_apply_failed', scheduledAt: null })).toBe('네이버에 확정하지 못해 확정 문자는 네이버에서 직접 확정한 뒤 보내요.');
  });

  it('모르는 reason의 네이버 후속 조치 카드는 그리지 않고 장수만 알린다', async () => {
    const server = serve(() => ok({ actions: [naverFollowUp, { ...naverFollowUp, id: 'n3', reason: 'relogin_required', customer: { name: '고객Z' } }], nextCursor: null }));
    home(server);
    expect(await row(/고객W/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /고객Z/ })).not.toBeInTheDocument();
    expect(screen.getByText(/표시하지 못한 카드/)).toBeInTheDocument();
  });

  it('네이버 후속 조치 카드 [치우기]는 3초 뒤 /dismiss만 보내고 문자는 보내지 않는다', async () => {
    const server = serve(({ method }) => method === 'GET' ? ok({ actions: [naverFollowUp], nextCursor: null }) : ok({ status: 'dismissing', undoUntil: '2026-12-09T00:00:03Z', cardVersion: 2 }));
    const user = home(server);
    await user.click(await row(/고객W/));
    await user.click(screen.getByRole('button', { name: '치우기' }));
    await waitFor(() => expect(server.writes()).toMatchObject([{ url: '/api/actions/n1/dismiss', body: { mode: 'soft', cardVersion: 1 } }]), { timeout: 4_000 });
  });

  const target: CardTarget = { appointmentId: 'a1', version: 1, startAt: '2026-12-22T01:00:00Z', durationMin: 60, menu: { id: 'm1', name: '수분 관리' } };
  const newStart = '2026-12-22T06:00:00Z';
  const sms = { willSend: false, reason: null, scheduledAt: null };
  const change: BookingChangeCard = { ...base, id: 'change', kind: 'booking_change', cardVersion: 1, summary: '오후로 바꿔 주세요.',
    customer: booking.customer, target, targetCandidates: [], candidateTotal: 1, targetChanged: false, startAt: newStart,
    durationMin: null, menu: null, menuCheck: false, menuText: null, timeCheck: null, warnings: [] };
  const cancel: BookingCancelCard = { ...base, id: 'cancel', kind: 'booking_cancel', cardVersion: 1, summary: '예약 취소해 주세요.',
    customer: booking.customer, target, targetCandidates: [], candidateTotal: 1, targetChanged: false };
  const changePreview = (current: CardTarget, startAt = newStart) => ok({
    kind: 'booking_change', target: current, startAt, durationMin: 60, menu: current.menu, warnings: [], confirmationSms: sms,
  });

  it('변경 대상 후보를 골라야 수락할 수 있고, 충돌 뒤 바뀐 예약과 새 카드 버전으로 다시 수락한다', async () => {
    const other = { ...target, appointmentId: 'a2', startAt: '2026-12-22T02:00:00Z' };
    const changed = { ...other, version: 2, startAt: '2026-12-22T03:00:00Z' };
    let removed = false;
    let refreshed = false;
    const server = serve(({ method, body }) => {
      if (method === 'GET') return ok({ actions: removed ? [] : [{ ...change, target: null, targetCandidates: [target, refreshed ? changed : other],
        cardVersion: refreshed ? 2 : 1, candidateTotal: 7 }], nextCursor: null });
      if (body?.cardVersion === 1) {
        refreshed = true;
        return fail(409, 'TARGET_CHANGED', { target: changed, cardVersion: 2 });
      }
      removed = true;
      return ok({ kind: 'booking_change', outcome: 'accepted', previousStartAt: changed.startAt, startAt: newStart, warnings: [], confirmationSms: sms });
    }, ({ body }) => body?.cardVersion === 1 ? fail(409, 'TARGET_CHANGED', { target: changed }) : changePreview(changed));
    const user = home(server);
    await user.click(await row(/예약 변경.*고객K/));
    const panel = await screen.findByRole('complementary', { name: '예약 변경 카드 상세' });
    expect(within(panel).getByText('그 밖에 5건')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '수락' })).toBeDisabled();
    const candidates = within(panel).getAllByRole('radio');
    await user.click(candidates[1]!);
    await waitFor(() => expect(within(panel).getByRole('button', { name: '수락' })).toBeEnabled());
    expect(server.writes()).toHaveLength(0);
    await user.click(within(panel).getByRole('button', { name: '수락' }));
    await within(panel).findByRole('button', { name: '다시 수락' });
    expect(within(panel).getByText(/오후 12:00.*60분/)).toBeInTheDocument();
    // 상단 알림도 대상 예약이 바뀌었다고 한다. 서버가 올린 카드 판을 다시 읽어도 "새 연락" 알림을 내지 않는다(QA 12/20).
    expect(screen.getByRole('alert')).toHaveTextContent('그사이 예약이 바뀌었어요. 지금 예약 내용을 확인해 주세요.');
    const reads = () => server.sent.filter(({ method }) => method === 'GET').length;
    const before = reads();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    const fresh = await screen.findByRole('complementary', { name: '예약 변경 카드 상세' });
    expect(within(fresh).getAllByText(/오후 12:00.*60분/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/새 연락으로 카드가 바뀌었어요/)).not.toBeInTheDocument();
    const retry = within(fresh).getByRole('button', { name: '다시 수락' });
    await waitFor(() => expect(retry).toBeEnabled());
    await user.click(retry);
    expect(await screen.findByText(/예약을 변경했어요/)).toBeInTheDocument();
    expect(server.writes().map(({ body }) => body)).toEqual([
      { cardVersion: 1, changes: {}, targetAppointmentId: 'a2', acceptSurface: 'web' },
      { cardVersion: 2, changes: {}, targetAppointmentId: 'a2', acceptSurface: 'web' },
    ]);
    expect(server.writes()[0]!.headers['Idempotency-Key']).not.toBe(server.writes()[1]!.headers['Idempotency-Key']);
  });

  it.each([true, false])('취소 카드를 수락한다. 이미 취소됐으면 치우기만 남긴다 (%s)', async (alreadyCancelled) => {
    let removed = false;
    const server = serve(({ method }) => {
      if (method === 'GET') return ok({ actions: removed ? [] : [{ ...cancel, customerDeclined: true }], nextCursor: null });
      if (alreadyCancelled) return fail(409, 'TARGET_CANCELLED');
      removed = true;
      return ok({ kind: 'booking_cancel', outcome: 'accepted', confirmationSms: sms });
    }, () => ok({ kind: 'booking_cancel', target: { ...target, menu: { id: 'm2', name: '바뀐 시술 메뉴' } }, confirmationSms: sms }));
    const user = home(server);
    await user.click(await row(/예약 취소.*고객K.*손님이 거절함/));
    const panel = await screen.findByRole('complementary', { name: '예약 취소 카드 상세' });
    expect(within(panel).getByText('손님이 거절함')).toBeInTheDocument();
    await waitFor(() => expect(within(panel).getByRole('button', { name: '수락' })).toBeEnabled());
    expect(within(panel).getByText(/바뀐 시술 메뉴/)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '수락' }));
    if (alreadyCancelled) {
      expect(await within(panel).findByText('예약이 이미 취소됐어요. 카드를 치워 주세요.')).toBeInTheDocument();
      expect(within(panel).queryByRole('button', { name: '수락' })).not.toBeInTheDocument();
      expect(within(panel).getByRole('button', { name: '치우기' })).toBeEnabled();
    } else {
      expect(await screen.findByText(/예약을 취소했어요/)).toBeInTheDocument();
      expect(screen.getByText('확정 문자는 보내지 않아요.')).toBeInTheDocument();
    }
    expect(server.writes()[0]!.body).toEqual({ cardVersion: 1, changes: {}, acceptSurface: 'web' });
  });

  it('전달받은 문의는 손님 미지정으로 보이고 답장·복사·문자 앱 열기가 없다', async () => {
    home(serve(() => ok({ actions: [{ ...inquiry, relayed: true, customer: { id: null, name: null, phone: null, hidden: false } }], nextCursor: null })));
    const row = await screen.findByRole('button', { name: /전달받은 문의.*손님 미지정/ });
    await userEvent.setup().click(row);
    const panel = await screen.findByRole('complementary', { name: '전달받은 문의 카드 상세' });
    expect(within(panel).getByRole('region', { name: '받은 원문' })).toBeInTheDocument();
    expect(within(panel).getAllByRole('button').map((b) => b.textContent)).toEqual(['치우기']);
    expect(within(panel).queryByRole('radio')).not.toBeInTheDocument();
  });

  it('취소 카드 목록 줄에 대상 예약의 날짜와 시각을 보이고, 후보가 여럿이면 붙이지 않는다(12/21 사용자 QA)', async () => {
    home(serve(() => ok({ actions: [cancel, { ...cancel, id: 'cancel2', customer: { ...booking.customer, name: '고객Z' }, target: null,
      targetCandidates: [target, { ...target, appointmentId: 'a2' }], candidateTotal: 2 }], nextCursor: null })));
    expect(within(await row(/예약 취소.*고객K/)).getByText('12. 22. (화) 오전 10:00 예약')).toBeInTheDocument();
    expect(within(await row(/예약 취소.*고객Z/)).queryByText(/ 예약$/)).not.toBeInTheDocument();
  });

  it.each([
    [booking, '예약 카드 상세'], [change, '예약 변경 카드 상세'], [inquiry, '문의 카드 상세'],
  ] as const)('거절 배지를 목록과 상세에 표시한다 ($kind)', async (card, label) => {
    const user = home(serve(() => ok({ actions: [{ ...card, customerDeclined: true }], nextCursor: null })));
    await user.click(await row(/손님이 거절함/));
    expect(within(await screen.findByRole('complementary', { name: label })).getByText('손님이 거절함')).toBeInTheDocument();
  });

  it('목록을 읽지 못하면 "카드 없음"이 아니라 실패와 [다시 시도]를 보이고, 다시 시도하면 카드가 보인다', async () => {
    let down = true;
    const user = home(serve(() => (down ? fail(503, 'UNAVAILABLE') : ok({ actions: [booking], nextCursor: null }))));
    const queue = screen.getByRole('region', { name: /내가 허가할 일/ });
    expect(await within(queue).findByText('불러오지 못했어요')).toBeInTheDocument();
    expect(within(queue).queryByText(/없어요/)).not.toBeInTheDocument();
    down = false;
    await user.click(within(queue).getByRole('button', { name: '다시 시도' }));
    expect(await row(/예약.*고객K/)).toBeInTheDocument();
  });

  it('422 칸 오류는 상세를 둔 채 알리고, 409 버전 충돌은 새 카드로 다시 열어 알린다', async () => {
    let reply = fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'REQUIRED' }] });
    let version = 2;
    const server = serve(({ method }) => (method === 'GET' ? ok({ actions: [{ ...booking, cardVersion: version }], nextCursor: null }) : reply));
    const user = home(server);
    await user.click(await row(/예약.*고객K/));
    await user.click(screen.getByRole('button', { name: '수락' }));
    expect(await screen.findByText('날짜·시각을 골라 주세요.')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: '예약 카드 상세' })).toBeInTheDocument();
    reply = fail(409, 'VERSION_CONFLICT', { currentVersion: 3 });
    version = 3;
    await user.click(screen.getByRole('button', { name: '수락' }));
    expect(await screen.findByText(/새 연락으로 카드가 바뀌었어요/)).toBeInTheDocument();
    reply = ok(accepted);
    await user.click(await screen.findByRole('button', { name: '수락' }));
    expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
    expect(server.writes().map(({ body }) => body?.cardVersion)).toEqual([2, 2, 3]);
  });

  const openAndAccept = async (server: ReturnType<typeof serve>) => {
    const user = home(server);
    await user.click(await row(/예약.*고객K/));
    await user.click(screen.getByRole('button', { name: '수락' }));
  };
  const list = () => ok({ actions: [booking], nextCursor: null });

  it.each([
    [{ willSend: true, reason: null, scheduledAt: null }, '확정 문자를 보내요.'],
    [{ willSend: true, reason: null, scheduledAt: '2026-12-09T23:00:00Z' }, '확정 문자는 오전 8:00에 보내요.'],
    [{ willSend: false, reason: 'opted_out', scheduledAt: null }, '문자 수신을 거부한 손님이라 확정 문자를 보내지 않아요.'],
    [{ willSend: false, reason: 'turned_off', scheduledAt: null }, '확정 문자는 보내지 않아요.'],
  ] as const)('수락 결과에 확정 문자가 어떻게 됐는지 한 줄로 알린다 — 예약은 들어가고 문자만 안 나간 경우도(%#)', async (confirmationSms, line) => {
    await openAndAccept(serve(({ method }) => (method === 'GET' ? list() : ok({ ...accepted, confirmationSms }))));
    expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
    expect(screen.getByText(line)).toBeInTheDocument();
  });

  it('같은 키·다른 본문(422)은 새 키로 저절로 다시 보내지 않고 목록을 다시 읽는다. 만료(409)는 알리고 상세를 닫는다', async () => {
    let reply = () => fail(422, 'IDEMPOTENCY_KEY_REUSED');
    const server = serve(({ method }) => (method === 'GET' ? list() : reply()));
    await openAndAccept(server);
    expect(await screen.findByText('수락 결과를 확인하지 못했어요. 목록을 다시 불러왔어요.')).toBeInTheDocument();
    await waitFor(() => expect(server.sent.filter(({ method }) => method === 'GET')).toHaveLength(2));
    expect(server.writes()).toHaveLength(1);
    reply = () => fail(409, 'CARD_EXPIRED');
    await userEvent.click(screen.getByRole('button', { name: '수락' }));
    expect(await screen.findByText('시간이 지나 만료된 카드예요.')).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: '예약 카드 상세' })).not.toBeInTheDocument();
  });

  it('빈 칸은 미리 보기가 알려 준 대로 묻고, 확정 문자 한 줄도 미리 보기 판정을 따른다. 서버가 빈 칸을 다르게 보면(422) 다시 읽고 처음부터 다시 묻는다', async () => {
    const noMenu = { ...booking, menu: null };
    let reply = () => fail(422, 'BLANKS_UNCONFIRMED', { fields: ['menu'] });
    const server = serve(({ method }) => (method === 'GET' ? ok({ actions: [noMenu], nextCursor: null }) : reply()),
      () => ok({ ...clean, blanks: ['menu'], confirmationSms: { willSend: false, reason: 'opted_out', scheduledAt: null } }));
    const user = home(server);
    await user.click(await row(/예약.*고객K/));
    expect(await screen.findByText('문자 수신을 거부한 손님이라 확정 문자를 보내지 않아요.')).toBeInTheDocument();
    const accept = () => screen.getByRole('button', { name: '수락' });
    const clear = () => within(screen.getByRole('group', { name: '메뉴가 비어 있어요' })).getByRole('radio', { name: '비우기' });
    expect(accept()).toHaveAttribute('aria-disabled', 'true');
    await user.click(clear());
    await user.click(accept());
    expect(await screen.findByText('비어 있는 칸을 다시 확인해 주세요.')).toBeInTheDocument();
    await waitFor(() => expect(server.sent.filter(({ method }) => method === 'GET')).toHaveLength(2));
    await waitFor(() => expect(clear()).not.toBeChecked());
    expect(accept()).toHaveAttribute('aria-disabled', 'true');
    reply = () => ok(accepted);
    await user.click(clear());
    await user.click(accept());
    expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
    expect(server.writes().map(({ body }) => body?.clearedBlanks)).toEqual([['menu'], ['menu']]);
  });

  it('명단 손님에 붙은 카드는 값이 있는 이름·번호를 고칠 수 없고, 빈 칸은 채울 수 있다(계약 CUSTOMER_LOCKED)', async () => {
    const linked = { ...booking, customer: { id: 'c1', name: '고객K', phone: null, hidden: false } };
    const user = home(serve(() => ok({ actions: [linked], nextCursor: null })));
    await user.click(await row(/예약.*고객K/));
    expect(screen.queryByRole('button', { name: '이름 고치기' })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('group', { name: '전화번호가 비어 있어요' })).getByRole('radio', { name: '수정' }));
    expect(screen.getByRole('textbox', { name: '전화번호' })).toBeInTheDocument();
  });

  it.each([
    ['BLANKS_UNCONFIRMED', { fields: ['menu'] }, '비어 있는 칸을 다시 확인해 주세요.'],
    ['VALIDATION_FAILED', { fields: [{ field: 'customerName', code: 'CUSTOMER_LOCKED' }] }, '명단에 있는 손님의 이름·번호는 고객 화면에서 고쳐 주세요.'],
    ['VALIDATION_FAILED', { fields: [{ field: 'customerPhone', code: 'INVALID' }] }, '날짜·시각과 이름이나 번호를 확인해 주세요.'],
    ['VALIDATION_FAILED', {}, '날짜·시각과 이름이나 번호를 확인해 주세요.'],
  ])('수락 422 %s %j 안내', (code, details, text) => {
    expect(acceptRejectText(new HttpError(422, code, details))).toBe(text);
  });
});
