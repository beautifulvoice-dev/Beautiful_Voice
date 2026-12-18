// 주간 격자가 가로로 넘칠 때(담당자 칸 여럿, 설계 D2) 오늘·방금 넣은 날 칸이 오른쪽 밖에 숨지 않게 밀어 둔다.
// jsdom은 배치를 계산하지 않으므로 칸 위치를 정해 둔다: 시간 칸 52px + 날 칸 200px × 7, 보이는 폭 800px. 합성 데이터만.
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { seedCalendar } from '@/features/calendar/mockData';
import { weekDays } from '@/features/calendar/model';
import { WeekView } from '@/pages/calendar/WeekView';

const today = '2026-12-13'; // 일요일 — 주의 마지막 칸
const days = weekDays(today);
const seed = seedCalendar(today);
const data = { staff: seed.staff, appointments: [], blocks: [], businessHours: null, closures: [] };

function layOut() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const scroller = this.closest('.overflow-x-auto') as HTMLElement | null;
    const shift = scroller?.scrollLeft ?? 0;
    const i = this.dataset.day ? days.indexOf(this.dataset.day) : -1;
    const [left, right] = i >= 0 ? [52 + i * 200 - shift, 52 + (i + 1) * 200 - shift] : [0, 800];
    return { left, right, top: 0, bottom: 0, width: right - left, height: 0, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}
afterEach(() => { vi.restoreAllMocks(); });

const week = (focusDate: string, shown = data) => (
  <WeekView days={days} data={shown} today={today} now={Date.parse('2026-12-13T03:00:00Z')} onOpen={() => {}} focusDate={focusDate} />
);

it('오른쪽 밖에 있는 날(일요일 오늘)이면 그 칸 끝까지 보이게 가로로 민다', () => {
  layOut();
  const { container } = render(week(today));
  expect((container.querySelector('.overflow-x-auto') as HTMLElement).scrollLeft).toBe(52 + 7 * 200 - 800);
});

it('이미 보이는 날(월요일)이면 밀지 않는다', () => {
  layOut();
  const { container } = render(week(days[0]!));
  expect((container.querySelector('.overflow-x-auto') as HTMLElement).scrollLeft).toBe(0);
});

it('담당자 칸이 늦게 늘어나 격자가 넓어지면(데이터 도착·필터 해제) 다시 맞춘다', () => {
  layOut();
  const { container, rerender } = render(week(today, { ...data, staff: [] }));
  const box = container.querySelector('.overflow-x-auto') as HTMLElement;
  box.scrollLeft = 0; // 좁은 격자에서는 브라우저가 스크롤을 0으로 되돌린다
  rerender(week(today, { ...data, staff: [{ id: 's1', name: '박원장' }, { id: 's2', name: '이실장' }] }));
  expect(box.scrollLeft).toBe(52 + 7 * 200 - 800);
});
