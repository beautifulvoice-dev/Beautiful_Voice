// v2.6.2 web SLICE-W01 가운데 서버 계약을 기다리지 않는 것: AC-WEB-1(표시하지 못한 카드), AC-WEB-13(곧 만료 표식), AC-WEB-19(문의 추천 근거).
// 합성 데이터만. 시계는 가짜로 고정한다.
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { HomeCard } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';

const seed = seedHomeCards('2026-12-07');
type Seeded = Exclude<HomeCard, { kind: 'follow_up' }>; // 만료 시각이 있는 카드
const [bookingK, , bookingL, , inquiryN, inquiryOther] = seed as [Seeded, Seeded, Seeded, Seeded, Seeded, Seeded];

function home(cards: HomeCard[]) {
  const mock = createMockCards(() => null, cards);
  render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => mock.pending())} cards={mock} /></MemoryRouter>);
}
afterEach(() => { vi.useRealTimers(); });

it('AC-WEB-1 아는 카드는 서버가 준 순서로 보이고, 모르는 종류는 그리지 않고 장수만 알린다', async () => {
  home([bookingK, { ...bookingL, id: 'x1', kind: 'future_card' } as unknown as HomeCard]);
  await screen.findByRole('button', { name: /고객K/ });
  const rows = screen.getAllByRole('listitem').map((row) => row.textContent ?? '');
  expect(rows.findIndex((text) => text.includes('고객K'))).toBe(0);
  expect(rows.findIndex((text) => text.includes('고객A'))).toBeGreaterThan(0); // 완료 카드
  expect(rows.some((text) => text.includes('고객L'))).toBe(false);
  expect(screen.getByText(/표시하지 못한 카드 1장/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '새로 고침' })).not.toBeInTheDocument();
});

it('AC-WEB-1 모르는 종류가 없으면 알림도 없다', async () => {
  home([bookingK]);
  await screen.findByRole('button', { name: /고객K/ });
  expect(screen.queryByText(/표시하지 못한 카드/)).not.toBeInTheDocument();
});

it('AC-WEB-13 만료까지 2시간이 안 남은 카드에만 "곧 사라져요" 표식과 만료 시각이 보인다', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-08T07:30:00Z')); // 매장 시각 오후 4:30
  home([{ ...bookingK, expiresAt: '2026-12-08T09:00:00Z' }, { ...bookingL, expiresAt: '2026-12-08T09:30:00Z' }]);
  expect(within(await screen.findByRole('button', { name: /고객K/ })).getByText('곧 사라져요 · 오후 6:00까지')).toBeInTheDocument();
  expect(within(screen.getByRole('button', { name: /고객L/ })).queryByText(/곧 사라져요/)).not.toBeInTheDocument();
  // 열어 둔 채 시간이 지나면: 고객L은 2시간 안으로 들어와 표식이 붙고, 만료 시각이 지난 고객K는 표식이 빠진다.
  // 91분을 한 번에 돌리면 10초 읽기 546번이 쌓여 바쁜 CI에서 늦게 그려진다(흔들림) — 시계를 90분 옮기고,
  // 화면이 따라올 때까지 1분씩 돌려 분 시계를 깨운다(waitFor는 가짜 시계에서 제 기다림까지 넘겨 쓰지 않는다. 09:30 만료 전까지 여유가 있다).
  vi.setSystemTime(new Date('2026-12-08T09:00:00Z'));
  const badgeL = () => within(screen.getByRole('button', { name: /고객L/ })).queryByText('곧 사라져요 · 오후 6:30까지');
  for (let minute = 0; minute < 10 && !badgeL(); minute += 1) await act(async () => { vi.advanceTimersByTime(60 * 1000); });
  expect(badgeL()).toBeInTheDocument();
  expect(within(screen.getByRole('button', { name: /고객K/ })).queryByText(/곧 사라져요/)).not.toBeInTheDocument();
});

it('AC-WEB-19 "됩니다"가 추천인 문의 카드에만 캘린더 예약만 봤다는 한 줄이 보인다', async () => {
  const user = userEvent.setup();
  home([inquiryN, inquiryOther]);
  await user.click(await screen.findByRole('button', { name: /고객N/ }));
  let panel = await screen.findByRole('complementary', { name: '문의 카드 상세' });
  expect(within(panel).getByRole('radio', { name: '됩니다' })).toBeChecked();
  expect(within(panel).getByText('캘린더에 등록된 예약만 보고 판단했어요.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /010-0000-0206/ }));
  panel = await screen.findByRole('complementary', { name: '문의 카드 상세' });
  expect(within(panel).getByRole('radio', { name: '다른 시간' })).toBeChecked();
  expect(within(panel).queryByText(/캘린더에 등록된 예약만/)).not.toBeInTheDocument();
});
