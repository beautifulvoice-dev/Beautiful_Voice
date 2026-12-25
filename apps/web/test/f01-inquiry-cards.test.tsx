// F01 홈 문의 카드(설계 20 §7·끝 장): 템플릿 둘, 미리 채우기, 빈 칸 확인, 복사는 유지·문자 앱 열기는 완료(D-117), 치우기 3초 실행 취소, 대체되면 빠짐.
// 3초 실행 취소는 가짜 시계로 넘긴다(실제로 기다리지 않는다).
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { BookingCard, InquiryCard } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { HttpError, NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { replyDateText, smsHref } from '@/pages/home/InquiryInspector';
import { setTestWidth } from './setup';

const TODAY = '2026-12-07';

function setup({ fakeTimers = false } = {}) {
  // shouldAdvanceTime: findBy·waitFor는 그대로 돌고, 3초는 advanceTimersByTime으로 바로 넘긴다.
  if (fakeTimers) vi.useFakeTimers({ shouldAdvanceTime: true });
  const cards = createMockCards(() => null, seedHomeCards(TODAY));
  const { unmount } = render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} /></MemoryRouter>);
  return { cards, unmount, user: userEvent.setup(fakeTimers ? { advanceTimers: vi.advanceTimersByTime } : {}) };
}
afterEach(() => { vi.useRealTimers(); });
const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const dismissIn = async (panel: HTMLElement, user: ReturnType<typeof userEvent.setup>) =>
  user.click(within(panel).getByRole('button', { name: '치우기' }));

async function openInquiry(name: RegExp, user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name }));
  return screen.findByRole('complementary', { name: '문의 카드 상세' });
}

const preview = (panel: HTMLElement) => within(panel).getByLabelText('답장 미리 보기');

// jsdom은 sms: 이동을 못 한다 — 주소만 받아 둔다.
const realLocation = window.location;
function captureLocation() {
  const fake = { href: '' };
  Object.defineProperty(window, 'location', { configurable: true, value: fake });
  return fake;
}
afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: realLocation }));

it('"됩니다"가 추천이면 손님이 말한 시각으로 채워져 있고, "다른 시간"으로 바꾸면 칸이 비어 있다', async () => {
  const { user } = setup();
  const panel = await openInquiry(/고객N/, user);
  expect(within(panel).getByRole('radio', { name: '됩니다' })).toBeChecked();
  expect(preview(panel)).toHaveTextContent('네, 12월 8일(화) 오후 7시 가능합니다. 예약해 드릴까요?');
  await user.click(within(panel).getByRole('radio', { name: '다른 시간' }));
  expect(within(panel).getByRole('textbox', { name: '날짜·시간' })).toHaveValue('');
  expect(preview(panel)).toHaveTextContent('죄송합니다, 그 시간은 어렵습니다. {날짜·시간}은 어떠세요?');
});

it('서버가 "다른 시간"을 추천하면 그쪽이 먼저 골라져 있고, 빈 칸이면 복사 전에 묻는다', async () => {
  // user-event가 가짜 클립보드를 붙인다 — 그것을 읽어 확인한다.
  const { user } = setup();
  const panel = await openInquiry(/010-0000-0206/, user);
  expect(within(panel).getByRole('radio', { name: '다른 시간' })).toBeChecked();
  await user.click(within(panel).getByRole('button', { name: '복사' }));
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('날짜·시간이 비어 있어요');
  expect(await navigator.clipboard.readText()).toBe('');
  await user.click(screen.getByRole('button', { name: '채우기' }));
  await user.type(within(panel).getByRole('textbox', { name: '날짜·시간' }), '12월 10일 오후 2시');
  await user.click(within(panel).getByRole('button', { name: '복사' }));
  expect(await navigator.clipboard.readText()).toBe('죄송합니다, 그 시간은 어렵습니다. 12월 10일 오후 2시은 어떠세요?');
  expect(await within(panel).findByText('답장을 복사했어요.')).toBeInTheDocument();
});

it('상세에 근거 원문을 온 순서로 보이고, 남은 원문이 없으면 요약이라고 밝힌다. 읽지 못하면 다시 부를 수 있다', async () => {
  const { cards, user } = setup();
  const evidence = vi.spyOn(cards, 'evidence').mockRejectedValueOnce(new Error('network')).mockResolvedValue([
    { id: 'i1', channel: 'sms', direction: 'inbound', occurredAt: '2026-12-08T00:00:00Z', text: '첫 번째 합성 원문' },
    { id: 'i2', channel: 'sms', direction: 'outbound', occurredAt: '2026-12-08T00:01:00Z', text: '합성 원장 답장' },
    { id: 'i3', channel: 'call', direction: 'inbound', occurredAt: '2026-12-08T00:02:00Z', text: null },
  ]);
  const panel = await openInquiry(/고객N/, user);
  const source = within(panel).getByRole('region', { name: '받은 원문' });
  expect(await within(source).findByRole('alert')).toHaveTextContent('원문을 불러오지 못했어요.');
  await user.click(within(source).getByRole('button', { name: '원문 다시 불러오기' }));
  const items = await within(source).findAllByRole('listitem');
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveTextContent(/문자.*받음.*첫 번째 합성 원문/);
  expect(items[1]).toHaveTextContent(/문자.*내가 보냄.*합성 원장 답장/);
  expect(items[2]).toHaveTextContent(/통화.*남아 있는 원문이 없어요\. 위 글은 요약이에요\./);
  expect(evidence).toHaveBeenCalledTimes(2);
});

it('번호가 없으면 문자 앱 열기를 끈다', async () => {
  setTestWidth(375);
  const { cards, user } = setup();
  await screen.findByRole('button', { name: /고객N/ });
  const inquiry = cards.pending().find(({ id }) => id.endsWith('205')) as InquiryCard;
  act(() => cards.upsert({ ...inquiry, customer: { id: null, name: '고객Q', phone: null, hidden: false } }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const panel = await openInquiry(/고객Q/, user);
  expect(within(panel).getByRole('button', { name: '문자 앱 열기' })).toBeDisabled();
  expect(within(panel).getByText('번호가 없어 문자 앱을 열 수 없어요.')).toBeInTheDocument();
});

it('문자 앱 주소는 한글·줄바꿈·&·?를 인코딩하고, 풀면 원래 문구와 같다', () => {
  const body = '네, 12월 9일(화) 오후 3시 가능합니다.\n주차 & 예약 확인?';
  const href = smsHref('01000000205', body);
  expect(href).toMatch(/^sms:01000000205\?body=[^\s&?]*$/u);
  expect(decodeURIComponent(href.split('?body=')[1]!)).toBe(body);
  expect(replyDateText('2026-12-09T05:30:00.000Z')).toBe('12월 9일(수) 오후 2시 30분');
});

it('같은 손님의 예약 카드가 오면 문의는 대체돼 목록에서 내려간다', async () => {
  const { cards } = setup();
  expect(await screen.findByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  const booking = cards.pending().find(({ kind }) => kind === 'booking_registration') as BookingCard;
  act(() => cards.upsert({ ...booking, id: 'new-booking', customer: { id: null, name: '고객N', phone: '01000000205', hidden: false } }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: /예약.*고객N/ })).toBeInTheDocument();
});

it('PC 폭에서는 [문자 앱 열기] 없이 [복사]만 둔다 — 열 앱이 없는데 완료로 내려가지 않게', async () => {
  const { cards, user } = setup();
  const complete = vi.spyOn(cards, 'complete');
  const panel = await openInquiry(/고객N/, user);
  expect(within(panel).queryByRole('button', { name: '문자 앱 열기' })).not.toBeInTheDocument();
  await user.click(within(panel).getByRole('button', { name: '복사' }));
  expect(complete).not.toHaveBeenCalled();
});

it('[문자 앱 열기](휴대폰 폭)는 완료 요청을 보내고 문자 앱을 열며, 카드는 대기 목록에서 내려간다(D-117)', async () => {
  setTestWidth(375);
  const { cards, user } = setup();
  const complete = vi.spyOn(cards, 'complete');
  const panel = await openInquiry(/고객N/, user);
  await user.click(within(panel).getByRole('button', { name: '복사' }));
  expect(complete).not.toHaveBeenCalled(); // [복사]만으로는 남는다
  const location = captureLocation();
  await user.click(within(panel).getByRole('button', { name: '문자 앱 열기' }));
  expect(complete).toHaveBeenCalledWith(expect.stringMatching(/205$/), 1, expect.any(String));
  expect(location.href).toBe(smsHref('01000000205', '네, 12월 8일(화) 오후 7시 가능합니다. 예약해 드릴까요?'));
  expect(await screen.findByText('고객N님 문의를 완료로 내렸어요.')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument());
});

it('완료 요청이 실패해도 문자 앱은 열고, 목록을 다시 읽어 카드는 남는다. 결과를 모르면 다시 열 때 같은 키로 보낸다', async () => {
  setTestWidth(375);
  const { cards, user } = setup();
  const complete = vi.spyOn(cards, 'complete').mockRejectedValueOnce(new NetworkError());
  let panel = await openInquiry(/고객N/, user);
  const location = captureLocation();
  await user.click(within(panel).getByRole('button', { name: '문자 앱 열기' }));
  expect(location.href).toMatch(/^sms:01000000205\?body=/);
  expect(await screen.findByRole('alert')).toHaveTextContent('문의 완료를 확인하지 못했어요.');
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  panel = await openInquiry(/고객N/, user);
  await user.click(within(panel).getByRole('button', { name: '문자 앱 열기' }));
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[1]![2]).toBe(complete.mock.calls[0]![2]);
});

it('[치우기]는 바로 목록에서 빼고 3초 안에 [실행 취소]하면 아무것도 보내지 않는다. 3초가 지나면 보낸다', async () => {
  const { cards, user } = setup({ fakeTimers: true });
  const dismiss = vi.spyOn(cards, 'dismiss');
  await dismissIn(await openInquiry(/고객N/, user), user);
  expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument();
  expect(screen.getByText('고객N님 문의를 치웠어요.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /실행 취소/ }));
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  await pass(3_200);
  expect(dismiss).not.toHaveBeenCalled();
  await dismissIn(await openInquiry(/고객N/, user), user);
  await pass(3_000);
  expect(dismiss).toHaveBeenCalledWith(expect.stringMatching(/205$/), 1, expect.any(String));
  await waitFor(() => expect(screen.queryByRole('button', { name: /실행 취소/ })).not.toBeInTheDocument());
  expect(cards.pending().some(({ id }) => id.endsWith('205'))).toBe(false);
  expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument();
});

it('두 번째 카드를 치워도 첫 카드의 3초와 [실행 취소]는 그대로다(S3-R3)', async () => {
  const { cards, user } = setup({ fakeTimers: true });
  const dismiss = vi.spyOn(cards, 'dismiss');
  await dismissIn(await openInquiry(/고객N/, user), user);
  await pass(1_000);
  await dismissIn(await openInquiry(/010-0000-0206/, user), user);
  expect(dismiss).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '고객N님 문의 치우기 실행 취소' }));
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '010-0000-0206님 문의 치우기 실행 취소' })).toBeInTheDocument();
  await pass(3_000);
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(dismiss).toHaveBeenCalledWith(expect.stringMatching(/206$/), 1, expect.any(String));
});

it('치운 뒤 포커스는 그 카드의 [실행 취소]로 간다 — 누른 [치우기]가 사라져도 키보드로 3초 안에 닿게', async () => {
  const { user } = setup({ fakeTimers: true });
  await dismissIn(await openInquiry(/고객N/, user), user);
  await waitFor(() => expect(screen.getByRole('button', { name: /실행 취소/ })).toHaveFocus());
});

it('3초 안에 화면을 떠나면 남은 치우기를 모두 바로 보낸다', async () => {
  const { cards, user, unmount } = setup({ fakeTimers: true });
  const dismiss = vi.spyOn(cards, 'dismiss');
  await dismissIn(await openInquiry(/고객N/, user), user);
  await dismissIn(await openInquiry(/010-0000-0206/, user), user);
  expect(dismiss).not.toHaveBeenCalled();
  unmount();
  expect(dismiss).toHaveBeenCalledTimes(2);
});

it('치우기가 실패하면 카드를 되돌리고 알린다. 결과를 모르면 다시 치울 때 같은 키, 그사이 바뀐 카드(409)면 새 키로 보낸다', async () => {
  const { cards, user } = setup({ fakeTimers: true });
  const dismiss = vi.spyOn(cards, 'dismiss')
    .mockRejectedValueOnce(new NetworkError())
    .mockRejectedValueOnce(new HttpError(409, 'VERSION_CONFLICT'));
  await dismissIn(await openInquiry(/고객N/, user), user);
  await pass(3_000);
  expect(await screen.findByRole('alert')).toHaveTextContent('치우지 못했어요. 다시 눌러 주세요.');
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  await dismissIn(await openInquiry(/고객N/, user), user);
  await pass(3_000);
  expect(await screen.findByRole('alert')).toHaveTextContent('그사이 바뀐 카드예요.');
  await dismissIn(await openInquiry(/고객N/, user), user);
  await pass(3_000);
  await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(3));
  const keys = dismiss.mock.calls.map((call) => call[2]);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
});

it('물어본 시각이 없는 문의(취소 등)는 답장을 미리 고르지 않는다 — 고르기 전에는 초안이 없고 복사·문자 앱 열기를 누를 수 없다', async () => {
  setTestWidth(375);
  const { cards, user } = setup();
  await screen.findByRole('button', { name: /고객N/ });
  const inquiry = cards.pending().find(({ id }) => id.endsWith('205')) as InquiryCard;
  act(() => cards.upsert({ ...inquiry, summary: '예약을 취소하고 싶어요', askedStartAt: null, suggestedReply: 'other_time' }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const panel = await openInquiry(/고객N/, user);
  for (const name of ['됩니다', '다른 시간']) expect(within(panel).getByRole('radio', { name })).not.toBeChecked();
  expect(within(panel).queryByLabelText('답장 미리 보기')).not.toBeInTheDocument();
  for (const name of ['복사', '문자 앱 열기']) expect(within(panel).getByRole('button', { name })).toBeDisabled();
  await user.click(within(panel).getByRole('radio', { name: '다른 시간' }));
  expect(preview(panel)).toHaveTextContent('죄송합니다, 그 시간은 어렵습니다.');
  for (const name of ['복사', '문자 앱 열기']) expect(within(panel).getByRole('button', { name })).toBeEnabled();
});
