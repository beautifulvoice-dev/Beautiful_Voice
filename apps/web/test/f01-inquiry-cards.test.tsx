// F01 홈 문의 카드(설계 20 §7·끝 장): 템플릿 둘, 미리 채우기, 빈 칸 확인, 복사는 유지·문자 앱 열기는 완료(D-117), 치우기 3초 실행 취소, 대체되면 빠짐.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { BookingCard } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { replyDateText, smsHref } from '@/pages/home/InquiryInspector';

const TODAY = '2026-12-07';

function setup() {
  const cards = createMockCards(() => null, seedHomeCards(TODAY));
  render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} /></MemoryRouter>);
  return { cards, user: userEvent.setup() };
}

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

it('번호가 없으면 문자 앱 열기를 끈다', async () => {
  const { cards, user } = setup();
  await screen.findByRole('button', { name: /고객N/ });
  const inquiry = cards.pending().find(({ id }) => id.endsWith('205'))!;
  act(() => cards.upsert({ ...inquiry, customer: { id: null, name: '고객Q', phone: null } }));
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
  act(() => cards.upsert({ ...booking, id: 'new-booking', customer: { id: null, name: '고객N', phone: '01000000205' } }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: /예약.*고객N/ })).toBeInTheDocument();
});

it('[문자 앱 열기]는 완료 요청을 보내고 문자 앱을 열며, 카드는 대기 목록에서 내려간다(D-117)', async () => {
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

it('완료 요청이 실패해도 문자 앱은 열고, 목록을 다시 읽어 카드는 남는다', async () => {
  const { cards, user } = setup();
  vi.spyOn(cards, 'complete').mockRejectedValueOnce(new NetworkError());
  const panel = await openInquiry(/고객N/, user);
  const location = captureLocation();
  await user.click(within(panel).getByRole('button', { name: '문자 앱 열기' }));
  expect(location.href).toMatch(/^sms:01000000205\?body=/);
  expect(await screen.findByRole('alert')).toHaveTextContent('문의 완료를 확인하지 못했어요.');
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
});

it('[치우기]는 바로 목록에서 빼고 3초 안에 [실행 취소]하면 아무것도 보내지 않는다. 3초가 지나면 보낸다', { timeout: 10_000 }, async () => {
  const { cards, user } = setup();
  const dismiss = vi.spyOn(cards, 'dismiss');
  let panel = await openInquiry(/고객N/, user);
  await user.click(within(panel).getByRole('button', { name: '치우기' }));
  expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument();
  expect(screen.getByText('고객N님 문의를 치웠어요.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '실행 취소' }));
  expect(screen.getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 3_200));
  expect(dismiss).not.toHaveBeenCalled();
  panel = await openInquiry(/고객N/, user);
  await user.click(within(panel).getByRole('button', { name: '치우기' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith(expect.stringMatching(/205$/), 1, expect.any(String)), { timeout: 4_000 });
  await waitFor(() => expect(screen.queryByRole('button', { name: '실행 취소' })).not.toBeInTheDocument());
  expect(cards.pending().some(({ id }) => id.endsWith('205'))).toBe(false);
  expect(screen.queryByRole('button', { name: /문의.*고객N/ })).not.toBeInTheDocument();
});
