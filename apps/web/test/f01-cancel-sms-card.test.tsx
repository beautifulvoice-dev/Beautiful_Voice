// 홈 취소 문자 카드(D-143·D-144, M7-F13, 설계 32): 목록·상세, [수락] 결과 문구, 결과를 모를 때 같은 키, [치우기] 3초 실행 취소. 가짜 API·합성 데이터만.
// 실제 모드에서 숨기는 것은 cards-http.test.tsx가 본다. 일괄 수락은 웹에 아직 없어 뺄 곳이 없다(C3).
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import { shopIso } from '@/features/calendar/bookingText';
import { addDays, shopDate } from '@/features/calendar/model';
import type { CancelSmsResult } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { HttpError, NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';

const CARD = '00000000-0000-4000-8000-000000000961'; // 되돌리기 가짜 저장소(revertMock)가 돌려주는 카드 id
const today = shopDate(Date.now());

function setup() {
  const cards = createMockCards(() => null, seedHomeCards('2026-12-07'));
  const resolve = vi.spyOn(cards, 'resolveCancelSms');
  render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} contacts={null} recent={null} /></MemoryRouter>);
  return { cards, resolve, user: userEvent.setup() };
}
const row = () => screen.findByRole('button', { name: /취소 문자.*고객B.*취소 문자 보낼까요\?/ });
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await row());
  return screen.findByRole('complementary', { name: '취소 문자 카드 상세' });
}

it('취소 문자 카드가 목록에 보이고, 상세에 되돌린 예약과 서버가 만든 보낼 문자를 그대로 보인다. 열어 보기만으로는 보내지 않는다', async () => {
  const { resolve, user } = setup();
  const panel = await open(user);
  expect(within(panel).getByText('12/8(화) 11:00')).toBeInTheDocument();
  expect(within(panel).getByText(/예약을 되돌렸어요.*취소 문자를 보낼까요\?/)).toBeInTheDocument();
  expect(within(panel).getByLabelText('보낼 문자')).toHaveTextContent('[가짜 매장] 고객B님, 12/8(화) 11:00 예약 취소 안내 문자예요. (가짜 미리 보기)');
  expect(resolve).not.toHaveBeenCalled();
});

it.each<[CancelSmsResult, string]>([
  [{ outcome: 'queued', scheduledFor: null }, '취소 문자를 보냈어요.'],
  [{ outcome: 'queued', scheduledFor: shopIso(today, '08:00') }, '오늘 오전 8:00에 취소 문자를 보내요.'],
  [{ outcome: 'queued', scheduledFor: shopIso(addDays(today, 1), '08:00') }, '내일 오전 8:00에 취소 문자를 보내요.'],
  [{ outcome: 'skipped', reason: 'original_not_sent' }, '손님에게 나간 문자가 없어서 취소 문자는 보내지 않았어요.'],
  [{ outcome: 'skipped', reason: 'missing_phone' }, '취소 문자를 보낼 수 없어요. 손님에게 직접 알려 주세요.'],
])('[수락]하면 결과를 한 줄로 알리고 카드가 목록에서 빠진다(%#)', async (result, text) => {
  const { cards, resolve, user } = setup();
  cards.cancelSmsResult = result;
  await open(user);
  await user.click(screen.getByRole('button', { name: '수락' }));
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(resolve).toHaveBeenCalledWith(CARD, 1, expect.any(String));
  await waitFor(() => expect(screen.queryByRole('button', { name: /취소 문자.*고객B/ })).not.toBeInTheDocument());
  expect(screen.queryByRole('complementary', { name: '취소 문자 카드 상세' })).not.toBeInTheDocument();
});

it('결과를 모르면(연결 끊김) 카드를 열어 둔 채 알리고, 다시 [수락]하면 같은 키로 보낸다', async () => {
  const { resolve, user } = setup();
  resolve.mockRejectedValueOnce(new NetworkError());
  await open(user);
  await user.click(screen.getByRole('button', { name: '수락' }));
  expect(await screen.findByText('수락 결과를 확인하지 못했어요. 다시 시도해 주세요.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '수락' }));
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
  expect(resolve.mock.calls[1]).toEqual(resolve.mock.calls[0]);
});

it.each([
  [new HttpError(409, 'CARD_EXPIRED'), '이미 지난 예약이에요.'],
  [new HttpError(422, 'VALIDATION_FAILED'), '문자를 보낼 수 없어요. 손님에게 직접 알려 주세요.'],
  [new HttpError(409, 'INVALID_TRANSITION'), '이미 처리됐거나 바뀐 카드예요.'],
])('서버가 거절하면 이유를 알리고 상세를 닫는다(%#)', async (error, text) => {
  const { resolve, user } = setup();
  resolve.mockRejectedValueOnce(error);
  await open(user);
  await user.click(screen.getByRole('button', { name: '수락' }));
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.queryByRole('complementary', { name: '취소 문자 카드 상세' })).not.toBeInTheDocument();
});

it('[치우기]: 바로 목록에서 빠지고, 3초 안에 [실행 취소]하면 돌아와 아무것도 보내지 않는다. 3초가 지나면 치우기만 보낸다', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { cards, resolve } = setup();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const dismiss = vi.spyOn(cards, 'dismiss');
    let panel = await open(user);
    await user.click(within(panel).getByRole('button', { name: '치우기' }));
    expect(screen.queryByRole('button', { name: /취소 문자.*고객B/ })).not.toBeInTheDocument();
    expect(screen.getByText('고객B님 취소 문자 카드를 치웠어요.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /실행 취소/ }));
    expect(await row()).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3_200); });
    expect(dismiss).not.toHaveBeenCalled();
    panel = await open(user);
    await user.click(within(panel).getByRole('button', { name: '치우기' }));
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(dismiss).toHaveBeenCalledWith(CARD, 1, expect.any(String));
    expect(resolve).not.toHaveBeenCalled();
    expect(cards.pending().some(({ id }) => id === CARD)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
