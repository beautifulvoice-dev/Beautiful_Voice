// BEA-175 수용 기준: 주·월 전환 / 시술·정리·차단이 다르게 보임 / 예약 카드에 고객·메뉴·담당자, 누르면 메모. rev.3.1: 정리는 시술 뒤, 겹쳐도 저장.
// 데이터는 합성(절대 규칙 8). 날짜는 주소로 고정해 언제 돌려도 같은 결과가 나오게 한다.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CalendarApiProvider, createMemoryCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { seedCalendar } from '@/features/calendar/mockData';
import { createMemoryCustomerApi, CustomerApiProvider, type CustomerApi } from '@/features/customers/api';
import {
  appointmentTimeText,
  forStaff,
  offGridAppointments,
  overlapColumns,
  hoursBase,
  isClosedDay,
  monthGrid,
  outsideHours,
  overlapsBlock,
  overlappingAppointmentIds,
  segmentsForDay,
  weekDays,
  weekTitle,
  type CalendarAppointment,
  type CalendarBlock,
  appointmentStartTimes, startTimes,
} from '@/features/calendar/model';
import { validDate } from '@/pages/calendar/CalendarPage';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

// 2026-11-16(월) ~ 22(일) 주. 시드는 이 주 월요일 기준.
const API = () => createMemoryCalendarApi(seedCalendar('2026-11-18'));

function renderAt(path: string, api: CalendarApi = API(), customers: CustomerApi = createMemoryCustomerApi()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CalendarApiProvider value={api}>
        <CustomerApiProvider value={customers}>
          <RouterProvider router={router} />
        </CustomerApiProvider>
      </CalendarApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const appt = (over: Partial<CalendarAppointment>): CalendarAppointment => ({
  id: 'x',
  customerName: '테스트',
  menuName: null,
  staffId: 's1',
  startAt: '2026-11-18T05:00:00Z', // 서울 14:00
  durationMin: 60,
  cleanupMin: 20,
  memo: null,
  status: 'scheduled',
  ...over,
});

it('고객 없는 네이버 예약의 이름과 상세를 표시하고 수정 동작은 숨긴다', async () => {
  const scene = seedCalendar('2026-11-18');
  scene.appointments.push(appt({ id: 'naver-guest', customerId: null, customerName: '합성네이버손님', staffId: null }));
  renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi(scene));
  await userEvent.click(await screen.findByRole('button', { name: /합성네이버손님/ }));
  expect(await screen.findByText('홈의 손님 확인 카드에서 고객을 연결하면 예약을 수정할 수 있어요.')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /합성네이버손님/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '시술 완료' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '더보기' })).not.toBeInTheDocument();
});

describe('캘린더 배치 규칙', () => {
  it('주는 월요일부터 7일, 달력은 꽉 찬 주 단위', () => {
    expect(weekDays('2026-11-20')).toEqual([
      '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22',
    ]);
    const m = monthGrid('2026-11-20');
    expect(m[0]).toBe('2026-10-26');
    expect(m.at(-1)).toBe('2026-12-06');
    expect(m.length % 7).toBe(0);
  });

  it('점유 = [시작, 시작 + 시술 + 정리): 14:00·시술 60분·정리 20분 → 시술 14:00~15:00, 정리 15:00~15:20(rev.3.1)', () => {
    const segs = segmentsForDay('2026-11-18', { appointments: [appt({})], blocks: [] });
    expect(segs).toEqual([
      { kind: 'care', sourceId: 'x', fromMin: 14 * 60, toMin: 15 * 60, staffId: 's1' },
      { kind: 'cleanup', sourceId: 'x', fromMin: 15 * 60, toMin: 15 * 60 + 20, staffId: 's1' },
    ]);
    expect(appointmentTimeText(appt({}))).toBe('14:00–15:00 · 정리 15:20까지');
    expect(appointmentTimeText(appt({ cleanupMin: 0 }))).toBe('14:00–15:00');
    // 담당자 미지정은 따로 "미지정" 줄(옵마 11/27)
    expect(segmentsForDay('2026-11-18', { appointments: [appt({ staffId: null, cleanupMin: 0 })], blocks: [] })[0]!.staffId).toBe('unassigned');
  });

  it('자정을 넘는 예약은 날마다 잘라 그린다', () => {
    const late = appt({ startAt: '2026-11-18T14:30:00Z', durationMin: 60, cleanupMin: 0 }); // 서울 23:30~00:30
    expect(segmentsForDay('2026-11-18', { appointments: [late], blocks: [] })).toMatchObject([{ fromMin: 1410, toMin: 1440 }]);
    expect(segmentsForDay('2026-11-19', { appointments: [late], blocks: [] })).toMatchObject([{ fromMin: 0, toMin: 30 }]);
  });

  it('취소·되돌림 예약은 그리지 않는다, 완료·노쇼는 그린다', () => {
    const segs = segmentsForDay('2026-11-18', {
      appointments: [
        appt({ id: 'c', status: 'cancelled' }),
        appt({ id: 'v', status: 'voided' }),
        appt({ id: 'd', status: 'completed', cleanupMin: 0 }),
        appt({ id: 'n', status: 'no_show', cleanupMin: 0 }),
      ],
      blocks: [],
    });
    expect(segs.map((s) => s.sourceId)).toEqual(['d', 'n']);
  });

  it('차단: 매장 전체는 줄 하나(null), 담당자 지정은 담당자마다', () => {
    const blocks = [
      { id: 'all', startAt: '2026-11-18T03:00:00Z', endAt: '2026-11-18T04:00:00Z', allStaff: true, staffIds: [], memo: null },
      { id: 'two', startAt: '2026-11-18T03:00:00Z', endAt: '2026-11-18T04:00:00Z', allStaff: false, staffIds: ['s1', 's2'], memo: null },
    ];
    const segs = segmentsForDay('2026-11-18', { appointments: [], blocks });
    expect(segs.map((s) => [s.sourceId, s.staffId])).toEqual([['all', null], ['two', 's1'], ['two', 's2']]);
  });

  it('격자(9~21시) 밖으로 걸친 예약을 위·아래로 나눈다 — 시술 + 정리 한 덩어리, 차단은 빼고(QA-05)', () => {
    const seg = (sourceId: string, kind: 'care' | 'cleanup' | 'block', fromMin: number, toMin: number) => ({ kind, sourceId, fromMin, toMin, staffId: null });
    expect(offGridAppointments([], [9, 21])).toEqual({ before: [], after: [] });
    expect(offGridAppointments([
      seg('early', 'care', 8 * 60 + 30, 9 * 60 + 30),
      seg('late', 'care', 20 * 60, 20 * 60 + 50), seg('late', 'cleanup', 20 * 60 + 50, 21 * 60 + 10),
      seg('inside', 'care', 10 * 60, 11 * 60),
      seg('block', 'block', 6 * 60, 23 * 60),
    ], [9, 21])).toEqual({ before: ['early'], after: ['late'] });
  });
});

describe('같은 담당자 열의 겹친 예약 나눠 그리기(QA-08·10)', () => {
  const seg = (sourceId: string, from: number, to: number, staffId: string | null = 's1', kind: 'care' | 'cleanup' | 'block' = 'care') =>
    ({ kind, sourceId, fromMin: from * 60, toMin: to * 60, staffId });
  it('겹치면 빈 칸부터 채워 나란히, 맞닿거나 다른 담당자·차단이면 나누지 않는다. 정리 시간도 점유', () => {
    const cols = overlapColumns([
      seg('blk', 13, 18, 's1', 'block'),
      seg('a', 14, 15),
      seg('b', 14.5, 15.5),
      seg('c', 15, 16), // a가 끝난 0번 칸을 다시 쓴다
      seg('d', 16, 17), // c와 맞닿음 — 새 덩어리
      seg('other', 14, 15, 's2'),
      seg('e', 17, 17.5),
      seg('e', 17.5, 18, 's1', 'cleanup'),
      seg('f', 17.75, 18.5), // e의 정리와 겹침
    ]);
    expect(Object.fromEntries(cols)).toEqual({
      a: { col: 0, cols: 2 },
      b: { col: 1, cols: 2 },
      c: { col: 0, cols: 2 },
      d: { col: 0, cols: 1 },
      other: { col: 0, cols: 1 },
      e: { col: 0, cols: 2 },
      f: { col: 1, cols: 2 },
    });
  });
});

describe('웹 주간 단독·겹침 나누기(D-184)', () => {
  const seg = (sourceId: string, from: number, to: number, kind: 'care' | 'block' = 'care') =>
    ({ kind, sourceId, fromMin: from * 60, toMin: to * 60, staffId: null });
  it('withBlocks면 차단도 예약과 겹칠 때 나란히 나눈다. 겹치지 않는 차단·예약은 한 칸 그대로', () => {
    const cols = overlapColumns([seg('blk', 13, 14, 'block'), seg('a', 13.5, 14.5), seg('b', 15, 16), seg('far', 17, 18, 'block')], { withBlocks: true });
    expect(Object.fromEntries(cols)).toEqual({
      blk: { col: 0, cols: 2 },
      a: { col: 1, cols: 2 },
      b: { col: 0, cols: 1 },
      far: { col: 0, cols: 1 },
    });
  });
});

describe('W1 디자인 규칙(SEED 옮기기)', () => {
  it('주 제목은 목요일이 든 달의 몇째 주 — 11/23~29는 11월 넷째 주, 10/26~11/1은 10월 다섯째 주', () => {
    expect(weekTitle('2026-11-24')).toBe('11월 넷째 주');
    expect(weekTitle('2026-11-18')).toBe('11월 셋째 주');
    expect(weekTitle('2026-11-01')).toBe('10월 다섯째 주');
    expect(weekTitle('2026-12-02')).toBe('12월 첫째 주');
  });

  it('휴무: 매주 요일 휴무와 날짜 구간 휴가', () => {
    const closures = [
      { id: 'w', kind: 'weekly' as const, weekday: 7 as const, note: null },
      { id: 'v', kind: 'vacation' as const, startDate: '2026-11-25', endDate: '2026-11-26', note: null },
    ];
    expect(['2026-11-22', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'].map((d) => isClosedDay(d, closures))).toEqual([true, false, true, true, false]);
  });

  it('영업시간 밖 구간: 점심시간 포함, 안 넣었으면 없음, 그 요일 구간이 없으면 하루 전체', () => {
    const hours = { 3: [{ open: '14:00', close: '19:00' }, { open: '10:00', close: '13:00' }] };
    expect(outsideHours('2026-11-18', hours)).toEqual([[0, 600], [780, 840], [1140, 1440]]);
    expect(outsideHours('2026-11-18', null)).toEqual([]);
    expect(outsideHours('2026-11-19', hours)).toEqual([[0, 1440]]);
    expect(hoursBase(['2026-11-18'], hours)).toEqual([9, 20]);
    expect(hoursBase(['2026-11-18'], null)).toEqual([9, 21]);
  });

  it('영업이 24:00까지면 뒤쪽 회색이 없고 세로 범위는 24시를 넘지 않는다(자정을 넘는 구간은 설정 검사 #39가 거부)', () => {
    const late = { 3: [{ open: '18:00', close: '24:00' }] };
    expect(outsideHours('2026-11-18', late)).toEqual([[0, 1080]]);
    expect(hoursBase(['2026-11-18'], late)).toEqual([17, 24]);
  });

  it('겹침: 그 담당자(또는 매장 전체) 관리 불가와 점유 구간이 겹칠 때만 — 정리 시간도 점유, 미지정 예약은 모든 차단', () => {
    const block = (over: Partial<CalendarBlock>): CalendarBlock => ({
      id: 'b', startAt: '2026-11-18T06:10:00Z', endAt: '2026-11-18T06:30:00Z', allStaff: false, staffIds: ['s1'], memo: null, ...over,
    }); // 서울 15:10~15:30 — 14:00 예약의 정리(15:00~15:20)와 겹침
    expect(overlapsBlock(appt({}), [block({})])).toBe(true);
    expect(overlapsBlock(appt({ cleanupMin: 0 }), [block({})])).toBe(false);
    expect(overlapsBlock(appt({}), [block({ staffIds: ['s2'] })])).toBe(false);
    expect(overlapsBlock(appt({ staffId: null }), [block({ staffIds: ['s2'] })])).toBe(true);
    expect(overlapsBlock(appt({}), [block({ staffIds: [], allStaff: true })])).toBe(true);
  });

  it('예약끼리 겹침: 같은 담당자이거나 한쪽이 미지정일 때만, 끝과 시작이 같으면 아님. 서버 값이 있으면 그것', () => {
    const a = appt({ id: 'a', cleanupMin: 10 }); // 14:00~15:10
    const others = [
      appt({ id: 'same', startAt: '2026-11-18T06:05:00Z' }), // 15:05 같은 담당자 — 정리와 겹침
      appt({ id: 'touch', startAt: '2026-11-18T06:10:00Z' }), // 15:10 — 끝과 시작이 같다
      appt({ id: 'other', staffId: 's2' }), // 다른 담당자
      appt({ id: 'none', staffId: null, startAt: '2026-11-18T04:30:00Z' }), // 미지정 13:30~14:50
      appt({ id: 'gone', status: 'cancelled' }),
    ];
    expect(overlappingAppointmentIds(a, [a, ...others])).toEqual(['same', 'none']);
    expect(overlappingAppointmentIds({ ...a, overlappingAppointmentIds: ['far'] }, [a])).toEqual(['far']);
  });

  it('담당자 거르기: 그 담당자 예약과, 그 담당자에게 걸린 차단·매장 전체 차단만', () => {
    const data = {
      staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
      appointments: [appt({ id: 'a1', staffId: 's1' }), appt({ id: 'a2', staffId: 's2' })],
      blocks: [
        { id: 'all', startAt: 'x', endAt: 'y', allStaff: true, staffIds: [], memo: null },
        { id: 'only2', startAt: 'x', endAt: 'y', allStaff: false, staffIds: ['s2'], memo: null },
      ],
      businessHours: null,
      closures: [],
    };
    const s1 = forStaff(data, 's1');
    // A·B 둘에게 걸린 차단을 A로 거르면 A 조각만 — B 조각이 전체 폭으로 겹쳐 그려지지 않게(#50 리뷰)
    const both = { ...data, blocks: [{ id: 'ab', startAt: '2026-11-18T01:00:00Z', endAt: '2026-11-18T02:00:00Z', allStaff: false, staffIds: ['s1', 's2'], memo: null }] };
    const onlyA = forStaff(both, 's1');
    expect(onlyA.blocks[0]!.staffIds).toEqual(['s1']);
    expect(segmentsForDay('2026-11-18', onlyA).filter((g) => g.kind === 'block').map((g) => g.staffId)).toEqual(['s1']);
    expect([s1.staff.map((s) => s.id), s1.appointments.map((a) => a.id), s1.blocks.map((b) => b.id)]).toEqual([['s1'], ['a1'], ['all']]);
    expect(forStaff(data, null)).toBe(data);
  });
});

describe('예약 넣기 시작 시각 목록(startTimes)', () => {
  it('미설정 매장과 휴무일을 기본 시간대와 구분한다', () => {
    const unconfigured = appointmentStartTimes('2026-11-17', null);
    expect(unconfigured.inside.size).toBe(96);
    const hours = { '1': [{ open: '10:00', close: '11:00' }] } as never;
    expect(appointmentStartTimes('2026-11-17', hours).inside.size).toBe(0);
    expect([...appointmentStartTimes('2026-11-16', hours).inside]).toEqual(['10:00', '10:15', '10:30', '10:45']);
  });
  it('영업시간이 없으면 09:00~20:45, 있으면 그 요일 구간 안 15분 단위(끝 시각은 빼고)', () => {
    const none = startTimes('2026-11-16', null);
    expect([none[0], none.at(-1), none.length]).toEqual(['09:00', '20:45', 48]);
    const split = startTimes('2026-11-16', {
      '1': [
        { open: '10:00', close: '12:00' },
        { open: '13:30', close: '14:30' },
      ],
    } as never);
    expect(split).toEqual(['10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45', '13:30', '13:45', '14:00', '14:15']);
    expect(startTimes('2026-11-17', { '1': [{ open: '10:00', close: '11:00' }] } as never)[0]).toBe('09:00'); // 그 요일 구간이 없으면 기본
  });
});

describe('캘린더 화면', () => {
  afterEach(() => vi.useRealTimers());

  it('관리 불가와 겹친 예약은 빨간 테두리와 "겹침", 완료는 옅게 + "완료", 노쇼는 "노쇼"', async () => {
    renderAt('/calendar?date=2026-11-18');
    const friday = await screen.findByRole('region', { name: '11월 20일' });
    const overlapped = within(friday).getByRole('button', { name: /한예린/ });
    expect(overlapped).toHaveAttribute('data-overlap', 'true');
    // 넓은 칸(담당자 1명)은 배지를 이름 옆·아랫줄 두 자리에 두고 칸 폭(@container)에 따라 하나만 보인다
    expect(within(overlapped).getAllByText('겹침')[0]!.closest('.seed-badge__root--size_large')).toHaveClass('seed-badge__root--tone_critical');
    const done = within(screen.getByRole('region', { name: '11월 16일' })).getByRole('button', { name: /김하늘/ });
    expect(done).toHaveAttribute('data-status', 'completed');
    expect(within(done).getAllByText('완료')[0]!.closest('.seed-badge__root--size_large')).toHaveClass('seed-badge__root--tone_positive');
    expect(done).not.toHaveTextContent('겹침');
    const noShow = within(screen.getByRole('region', { name: '11월 18일' })).getByRole('button', { name: /김하늘/ });
    expect(within(noShow).getAllByText('노쇼')[0]!.closest('.seed-badge__root--size_large')).toHaveClass('seed-badge__root--tone_critical');
  });

  it('영업시간 밖과 휴무일은 회색으로 덮는다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    expect(monday.querySelectorAll('[data-kind="closed"]').length).toBeGreaterThan(0); // 10시 전
    // 휴무일(웹)은 칸 전체가 회색 + 가운데 "정기 휴무"(디자인 .day.off)
    const sunday = screen.getByRole('region', { name: '11월 22일' });
    expect(sunday).toHaveClass('bg-cal-closed');
    expect(sunday.querySelector('[data-kind="closed"]')).toHaveTextContent('정기 휴무');
  });

  it('영업시간 밖 예약 한 건 때문에 주 전체 격자가 늘어나지 않고, 날 칸 위·아래 "영업시간 외 예약" 줄에서 열린다(QA-05 A안)', async () => {
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }],
        appointments: [
          appt({ id: 'early', customerName: '새벽손님', startAt: '2026-11-17T21:00:00Z' }), // 11/18 06:00
          appt({ id: 'late', customerName: '밤손님', startAt: '2026-11-18T14:00:00Z' }), // 11/18 23:00
        ],
        blocks: [],
      }),
    );
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    expect(wed.style.height).toBe('576px'); // 9~21시 그대로
    const before = within(wed).getByRole('group', { name: '18일 영업시간 전 예약 1건' });
    expect(before).toHaveTextContent('영업시간 외 예약 1건');
    expect(within(wed).getByRole('group', { name: '18일 영업시간 후 예약 1건' })).toHaveTextContent('23:00밤손님');
    await userEvent.click(within(before).getByRole('button', { name: /새벽손님/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('새벽손님');
  });

  it('담당자가 1명이면 칩이 없다', async () => {
    renderAt('/calendar?date=2026-11-18');
    await screen.findByRole('region', { name: '11월 16일' });
    expect(screen.queryByRole('radiogroup', { name: '담당자' })).not.toBeInTheDocument();
  });

  it('담당자가 2명이면 "전체·원장·보조" 칩으로 거르고, 카드에 담당자 이름이 보인다(가짜 담당자는 이 테스트에서만)', async () => {
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [appt({ id: 'p1', customerName: '손님가', staffId: 's1' }), appt({ id: 'p2', customerName: '손님나', staffId: 's2' })],
        blocks: [],
      }),
    );
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const chips = screen.getByRole('radiogroup', { name: '담당자' });
    expect(within(chips).getAllByRole('radio').map((r) => r.closest('label')!.textContent)).toEqual(['전체', '원장', '보조']);
    expect(within(chips).getByRole('radio', { name: '전체' })).toBeChecked();
    expect(within(wed).getByRole('button', { name: /손님가/ })).toHaveTextContent('원장');
    await userEvent.click(within(chips).getByRole('radio', { name: '보조' }));
    expect(within(wed).queryByRole('button', { name: /손님가/ })).not.toBeInTheDocument();
    expect(within(wed).getByRole('button', { name: /손님나/ }).parentElement!.style.width).toBe('calc(100% - 6px)'); // 한 줄이면 좌우 3px만 띄운다
  });

  it('오늘 칸에 지금 시각 빨간 줄이 있다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-18T05:30:00Z')); // 서울 수 14:30
    renderAt('/calendar?date=2026-11-18');
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const line = wed.querySelector<HTMLElement>('[data-kind="now"]')!;
    expect(line).not.toBeNull();
    expect(screen.getByRole('region', { name: '11월 17일' }).querySelector('[data-kind="now"]')).toBeNull();
  });

  it('주간 보기: 요일 7칸과 시술·정리·차단이 서로 다른 모양으로 보인다', async () => {
    // 오늘이 이 주에 들면 날 머리가 "· 오늘"로 바뀌므로 시계를 수요일로 고정한다
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-18T05:30:00Z')); // 서울 수 14:30
    renderAt('/calendar?date=2026-11-18');
    expect(await screen.findByRole('heading', { level: 2, name: '11월 셋째 주' })).toBeInTheDocument();
    await screen.findByRole('region', { name: '11월 16일' });
    // 날 머리 두 줄(요일 / 날짜), 휴무는 "일 · 정기 휴무"(디자인 .dh)
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toHaveLength(7);
    expect(heads[0]).toBe('월16');
    expect(heads[6]).toBe('일 · 정기 휴무22');
    expect(screen.getByRole('radio', { name: '주' })).toBeChecked();
    const kinds = new Set(Array.from(document.querySelectorAll('[data-kind]')).map((e) => e.getAttribute('data-kind')));
    for (const k of ['care', 'cleanup', 'block', 'closed']) expect(kinds).toContain(k);
  });

  it('예약 카드에 고객·메뉴·담당자가 보이고, 누르면 메모가 보인다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const card = within(monday).getByRole('button', { name: /이서윤/ });
    // 담당자 1명(넓은 칸): 1줄 = 이름, 2줄 = "메뉴 · 시작–끝"(11/22 옵마). 담당자 이름은 없다(W1)
    expect(card.querySelector('[data-part="name"]')).toHaveTextContent('이서윤');
    expect(card.querySelector('[data-part="menu-time"]')).toHaveTextContent('등 관리 · 14:00–15:00');
    expect(card).not.toHaveTextContent('원장');
    await userEvent.click(card);
    const dialog = await screen.findByRole('dialog', { name: '이서윤' });
    expect(dialog).toHaveTextContent('임산부 — 복부 관리 제외');
    expect(dialog).toHaveTextContent('11/16(월) 14:00–15:00 · 60분');
    expect(dialog).toHaveTextContent('정리 20분 · 15:20까지 일정이 잡혀요');
    expect(dialog).toHaveTextContent('예정'); // scheduled 화면 표기
  });

  it('담당자가 2명이면 같은 시각 2건이 나란히 보인다(가짜 담당자는 이 테스트에서만)', async () => {
    const twoStaff = createMemoryCalendarApi({
      staff: [
        { id: 's1', name: '원장' },
        { id: 's2', name: '보조' },
      ],
      appointments: [
        appt({ id: 'p1', customerName: '손님가', staffId: 's1' }),
        appt({ id: 'p2', customerName: '손님나', staffId: 's2' }),
      ],
      blocks: [],
    });
    renderAt('/calendar?date=2026-11-18', twoStaff);
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const a = within(wed).getByRole('button', { name: /손님가/ });
    const b = within(wed).getByRole('button', { name: /손님나/ });
    expect(b).toHaveTextContent('보조');
    expect(a.parentElement!.style.top).toBe(b.parentElement!.style.top);
    expect(a.parentElement!.style.left).not.toBe(b.parentElement!.style.left);
  });

  it('같은 담당자 겹침: 뒤 예약의 정리 띠는 앞 예약의 시술 영역을 가리지 않는다(#171 리뷰)', async () => {
    // 14:00 시작 두 예약 — 앞은 시술 60분, 뒤는 시술 30분 + 정리 30분. 14:30~15:00은 앞 예약을 눌러 열 수 있어야 한다.
    const api = createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }],
      appointments: [
        appt({ id: 'long', customerName: '손님긴', durationMin: 60, cleanupMin: 0 }),
        appt({ id: 'short', customerName: '손님짧', durationMin: 30, cleanupMin: 30 }),
      ],
      blocks: [],
    });
    renderAt('/calendar?date=2026-11-18', api);
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const long = within(wed).getByRole('button', { name: /손님긴/ });
    const strip = wed.querySelector('[data-kind="cleanup"]') as HTMLElement;
    // 감싸는 칸은 z를 두지 않아 쌓임 맥락을 만들지 않고, 시술 버튼만 z로 올라간다 — 정리 띠(z 없음)가 늘 시술 영역 아래다.
    expect(strip.className).not.toMatch(/\bz-/);
    // 테두리의 ::after는 버튼 위에 그리되, 예약을 감싸는 칸 자체에는 z-index를 주지 않는다.
    expect(strip.parentElement!.className).not.toMatch(/(?:^|\s)z-/);
    expect(long.className).toContain('z-[2]');
    await userEvent.click(long);
    expect(await screen.findByRole('heading', { name: /손님긴/ })).toBeInTheDocument();
  });

  it('웹 주간: 담당자가 달라도 시간이 겹치면 날 칸을 나눠 나란히, 겹치지 않으면 날 칸 전체 폭(D-184)', async () => {
    const api = createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
      appointments: [
        appt({ id: 'a', customerName: '손님가' }),
        appt({ id: 'b', customerName: '손님나', startAt: '2026-11-18T05:30:00Z' }),
        appt({ id: 'c', customerName: '손님다', staffId: 's2' }),
        appt({ id: 'd', customerName: '손님라', staffId: 's2', startAt: '2026-11-18T08:00:00Z' }), // 17:00 단독
      ],
      blocks: [],
    });
    renderAt('/calendar?date=2026-11-18', api);
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const box = (name: RegExp) => within(wed).getByRole('button', { name }).parentElement!.style;
    expect([box(/손님가/).left, box(/손님가/).width]).toEqual(['calc(0% + 3px)', 'calc(33.3333% - 4px)']);
    expect([box(/손님다/).left, box(/손님다/).width]).toEqual(['calc(33.3333% + 1px)', 'calc(33.3333% - 2px)']); // 같은 14:00 시작
    expect([box(/손님나/).left, box(/손님나/).width]).toEqual(['calc(66.6667% + 1px)', 'calc(33.3333% - 4px)']);
    expect([box(/손님라/).left, box(/손님라/).width]).toEqual(['calc(0% + 3px)', 'calc(100% - 6px)']);
    cleanup();

    // 담당자 1명 매장: 미지정 예약도 같은 전체 폭 열이라 겹치면 나눈다
    const one = createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }],
      appointments: [appt({ id: 'a', customerName: '손님가' }), appt({ id: 'u', customerName: '손님미', staffId: null })],
      blocks: [],
    });
    renderAt('/calendar?date=2026-11-18', one);
    const wed1 = await screen.findByRole('region', { name: '11월 18일' });
    const lefts = [/손님가/, /손님미/].map((name) => within(wed1).getByRole('button', { name }).parentElement!.style.left);
    expect(lefts).toEqual(['calc(0% + 3px)', 'calc(50% + 1px)']);
  });

  it('웹 주간: 담당자 2명이면 단독 카드도 전체 폭 + 카드 안에 담당자 이름, 칸 위치 안내는 없다. 1명이면 이름 없이 전체 폭(D-184)', async () => {
    const staff = [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }];
    const withNone = createMemoryCalendarApi({
      staff,
      appointments: [
        appt({ id: 'p1', customerName: '손님가', staffId: 's2' }),
        appt({ id: 'u1', customerName: '손님미', staffId: null, startAt: '2026-11-18T07:00:00Z' }),
      ],
      blocks: [],
    });
    renderAt('/calendar?date=2026-11-18', withNone);
    let wed = await screen.findByRole('region', { name: '11월 18일' });
    const full = 'calc(100% - 6px)';
    const ga = within(wed).getByRole('button', { name: /손님가/ });
    expect(ga.parentElement!.style.width).toBe(full);
    expect(ga.querySelector('[data-part="staff"]')).toHaveTextContent('보조');
    expect(ga).toHaveClass('text-sm'); // 전체 폭 1시간 칸은 작은 칸이 아니다
    const none = within(wed).getByRole('button', { name: /손님미/ });
    expect(none.parentElement!.style.width).toBe(full);
    expect(none.querySelector('[data-part="staff"]')).toHaveTextContent('미지정');
    expect(screen.queryByText(/칸 왼쪽/)).not.toBeInTheDocument();
    cleanup();

    const oneStaff = createMemoryCalendarApi({ staff: [staff[0]!], appointments: [appt({ id: 'u1', customerName: '손님미', staffId: null })], blocks: [] });
    renderAt('/calendar?date=2026-11-18', oneStaff);
    wed = await screen.findByRole('region', { name: '11월 18일' });
    expect(within(wed).getByRole('button', { name: /손님미/ }).parentElement!.style.width).toBe('calc(100% - 6px)');
    expect(wed.querySelector('[data-part="staff"]')).toBeNull();
  });

  it('웹 주간: 겹치는 차단이 있으면 예약과 나란히, 여러 담당자 차단은 한 칸으로(D-184)', async () => {
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
      appointments: [appt({ id: 'a', customerName: '손님가', staffId: 's2' })],
      blocks: [{ id: 'blk', startAt: '2026-11-18T05:30:00Z', endAt: '2026-11-18T06:30:00Z', allStaff: false, staffIds: ['s1', 's2'], memo: null, version: 1 }],
    }));
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const blocks = wed.querySelectorAll<HTMLElement>('[data-kind="block"]');
    expect(blocks).toHaveLength(1);
    expect([blocks[0]!.style.left, blocks[0]!.style.width]).toEqual(['calc(50% + 1px)', 'calc(50% - 4px)']);
    expect(within(wed).getByRole('button', { name: /손님가/ }).parentElement!.style.width).toBe('calc(50% - 4px)');
  });

  it('담당자가 1명이면 예약 카드가 칸 전체 너비다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const card = within(monday).getByRole('button', { name: /이서윤/ });
    expect(card.parentElement!.style.width).toBe('calc(100% - 6px)');
  });

  it('취소된 예약은 캘린더에 없다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const thursday = await screen.findByRole('region', { name: '11월 19일' });
    // 예약 칸은 없고, 관리 불가 칸(누르면 보기·지우기)만 있다.
    expect(within(thursday).queryAllByRole('button').filter((b) => b.dataset.kind !== 'block')).toEqual([]);
    expect(within(thursday).getByText('관리 불가')).toBeInTheDocument();
    expect(within(thursday).getByText('점심')).toBeInTheDocument();
  });

  it('주 ↔ 월 전환과 이전·다음 이동은 주소에 남는다', async () => {
    const router = renderAt('/calendar?date=2026-11-18');
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('radio', { name: '월' }));
    expect(await screen.findByRole('heading', { level: 2, name: '2026년 11월' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?view=month&date=2026-11-18');
    const day = await screen.findByRole('region', { name: '11월 20일' });
    expect(within(day).getByRole('button', { name: /15:00 한예린/ })).toBeInTheDocument();
    expect(within(day).getByText('관리 불가 · 원장 외출')).toBeInTheDocument();
    // 월로 바꿔도 관리 불가와 겹친 예약은 "겹침"으로 보인다(R50, #50 리뷰)
    const overlapped = within(day).getByRole('button', { name: /15:00 한예린/ });
    expect(overlapped).toHaveAttribute('data-overlap', 'true');
    expect(overlapped).toHaveTextContent('겹침');

    await userEvent.click(screen.getByRole('button', { name: '다음 달' }));
    expect(await screen.findByRole('heading', { level: 2, name: '2026년 12월' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: '주' }));
    expect(await screen.findByRole('heading', { level: 2, name: '12월 첫째 주' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '이전 주' }));
    expect(await screen.findByRole('heading', { level: 2, name: '11월 넷째 주' })).toBeInTheDocument();
  });

  it('월간 보기에서도 정리 시간이 있는 예약을 구분한다(시술 시작 + 정리 표시)', async () => {
    renderAt('/calendar?view=month&date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const withCleanup = within(monday).getByRole('button', { name: /14:00 이서윤/ });
    const cleanup = withCleanup.querySelector('[data-kind="cleanup"]');
    expect(cleanup).toHaveTextContent('정리 20분');
    expect(cleanup).toHaveAttribute('title', '정리 20분 · 15:20까지');
    expect(cleanup?.className).toContain('var(--cal-prep-stripe)');
    const completed = within(monday).getByRole('button', { name: /10:00 김하늘/ }).querySelector('[data-kind="cleanup"]');
    expect(completed?.className).toContain('var(--cal-done-text)');
    const tuesday = screen.getByRole('region', { name: '11월 17일' });
    const noCleanup = within(tuesday).getByRole('button', { name: /11:30 최유나/ });
    expect(noCleanup.querySelector('[data-kind="cleanup"]')).toBeNull();
  });

  it('주소의 날짜가 없는 날이면 오늘 기준으로 보여 준다', async () => {
    expect(validDate('2026-11-18')).toBe(true);
    expect(['2026-99-99', '2026-02-30', '2026-1-1', null].map(validDate)).toEqual([false, false, false, false]);
    renderAt('/calendar?date=2026-99-99');
    expect(await screen.findAllByRole('columnheader')).toHaveLength(7);
  });

  it('자정을 넘는 예약은 두 날 모두에 누를 수 있는 카드가 붙는다', async () => {
    const late = appt({ id: 'late', customerName: '심야손님', startAt: '2026-11-18T14:30:00Z', cleanupMin: 0 }); // 서울 수 23:30~목 00:30
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi({ staff: [{ id: 's1', name: '원장' }], appointments: [late], blocks: [] }));
    for (const day of ['11월 18일', '11월 19일']) {
      const region = await screen.findByRole('region', { name: day });
      expect(within(region).getByRole('button', { name: /심야손님/ })).toBeInTheDocument();
    }
  });

  it('불러오기 실패는 경고와 다시 시도로 보인다', async () => {
    let fail = true;
    const ok = API();
    renderAt('/calendar?date=2026-11-18', { ...ok, range: (f, t) => (fail ? Promise.reject(new Error('x')) : ok.range(f, t)) });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('region', { name: '11월 16일' })).toBeInTheDocument();
  });
});

describe('폰·웹 배치(캘린더 PR 2a) — 너비 기준 SEED md 768', () => {
  it('폰 주 보기: 위 7일 띠와 고른 날 하루 시간표, 띠에서 날을 누르면 시간표와 ?date가 바뀐다', async () => {
    setTestWidth(390);
    const router = renderAt('/calendar?date=2026-11-18');
    const strip = await screen.findByRole('group', { name: '날짜 고르기' });
    expect(within(strip).getAllByRole('button')).toHaveLength(7);
    expect(within(strip).getByRole('button', { name: /11월 18일 수요일/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(strip).getByRole('button', { name: /11월 16일 월요일 · 예약 03건/ })).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: /11월 22일 일요일 · 휴무/ })).toBeInTheDocument();
    // 하루 시간표 = 그날 칸 하나
    expect(screen.getAllByRole('region', { name: /^11월 \d+일$/ })).toHaveLength(1);
    expect(screen.getByRole('region', { name: '11월 18일' })).toBeInTheDocument();

    await userEvent.click(within(strip).getByRole('button', { name: /11월 16일 월요일/ }));
    expect(router.state.location.search).toBe('?view=week&date=2026-11-16');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    expect(within(monday).getByRole('button', { name: /이서윤/ })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '11월 18일' })).not.toBeInTheDocument();
  });

  it('폰 주 보기: 밀지 못해도 7일 띠 양옆 ‹ ›(이전 주·다음 주)로 주를 넘긴다(카본 QA-16②)', async () => {
    setTestWidth(390);
    const router = renderAt('/calendar?date=2026-11-18');
    await screen.findByRole('group', { name: '날짜 고르기' });
    await userEvent.click(screen.getByRole('button', { name: '다음 주' }));
    expect(await screen.findByRole('button', { name: /11월 25일 수요일/ })).toHaveAttribute('aria-pressed', 'true');
    expect(router.state.location.search).toBe('?view=week&date=2026-11-25');
    await userEvent.click(screen.getByRole('button', { name: '이전 주' }));
    expect(await screen.findByRole('button', { name: /11월 18일 수요일/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('폰 주 보기에서 담당자가 2명이면 하루 시간표 머리에 담당자별 칸 이름', async () => {
    setTestWidth(390);
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [appt({ id: 'p1', customerName: '손님가', staffId: 's1' }), appt({ id: 'p2', customerName: '손님나', staffId: 's2' })],
        blocks: [],
      }),
    );
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['원장', '보조']);
    const a = within(wed).getByRole('button', { name: /손님가/ });
    const b = within(wed).getByRole('button', { name: /손님나/ });
    expect(a.parentElement!.style.left).not.toBe(b.parentElement!.style.left);
  });

  it('폰 월 보기: 칸엔 예약 수만, 날을 누르면 아래에 그날 목록, 누르면 예약 보기', async () => {
    setTestWidth(390);
    const router = renderAt('/calendar?view=month&date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const cell = within(monday).getByRole('button', { name: '16일 · 예약 3건' });
    expect(cell).toHaveTextContent('3');
    expect(within(monday).queryByText(/이서윤/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '11월 22일' })).getByRole('button', { name: '22일 · 휴무' })).toBeInTheDocument();

    await userEvent.click(cell);
    expect(router.state.location.search).toBe('?view=month&date=2026-11-16');
    const list = await screen.findByRole('region', { name: '11/16(월) 예약' });
    expect(within(list).getByText('예약 03')).toBeInTheDocument();
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual([
      expect.stringContaining('10:00김하늘'),
      expect.stringContaining('14:00이서윤'),
      expect.stringContaining('16:00박지민'),
    ]);
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('완료');
    await userEvent.click(within(list).getByRole('button', { name: /이서윤/ }));
    expect(await screen.findByRole('dialog', { name: '이서윤' })).toBeInTheDocument();
  });

  it('폰 월 보기: 예약 상세 시트의 [X]를 누르면 닫힌다(QA-02)', async () => {
    setTestWidth(390);
    renderAt('/calendar?view=month&date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: '16일 · 예약 3건' }));
    const list = await screen.findByRole('region', { name: '11/16(월) 예약' });
    await userEvent.click(within(list).getByRole('button', { name: /이서윤/ }));
    const sheet = await screen.findByRole('dialog', { name: '이서윤' });
    await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '이서윤' })).not.toBeInTheDocument());
  });

  it('폰 월 보기: 관리 불가와 겹치는 예약에만 겹침을 표시한다', async () => {
    setTestWidth(390);
    const data = seedCalendar('2026-11-18');
    data.appointments.push(appt({ id: 'after-block', customerName: '합성 고객', startAt: '2026-11-20T08:00:00Z' }));
    renderAt('/calendar?view=month&date=2026-11-18', createMemoryCalendarApi(data));

    const friday = await screen.findByRole('region', { name: '11월 20일' });
    await userEvent.click(within(friday).getByRole('button', { name: /20일 · 예약/ }));
    const list = await screen.findByRole('region', { name: '11/20(금) 예약' });
    expect(within(list).getByRole('button', { name: /한예린/ })).toHaveTextContent('겹침');
    expect(within(list).getByRole('button', { name: /합성 고객/ })).not.toHaveTextContent('겹침');
  });

  it('폰 월 보기: 담당자가 2명이면 목록 줄에 "메뉴 · 담당자"', async () => {
    setTestWidth(390);
    renderAt(
      '/calendar?view=month&date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [appt({ id: 'p1', customerName: '손님가', staffId: 's2', menuName: '등 관리' })],
        blocks: [],
      }),
    );
    const list = await screen.findByRole('region', { name: '11/18(수) 예약' });
    expect(within(list).getByRole('button', { name: /손님가/ })).toHaveTextContent('등 관리 · 보조');
  });

  it('웹 월 보기: 날마다 3건까지 이름, 넘치면 "+N"', async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      appt({ id: `m${i}`, customerName: `손님${i}`, startAt: `2026-11-18T0${i}:00:00Z`, cleanupMin: 0, durationMin: 30 }),
    );
    renderAt('/calendar?view=month&date=2026-11-18', createMemoryCalendarApi({ staff: [{ id: 's1', name: '원장' }], appointments: many, blocks: [] }));
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    expect(within(wed).getAllByRole('button')).toHaveLength(3);
    expect(within(wed).getByText('+2')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '날짜 고르기' })).not.toBeInTheDocument();
  });
  it('폰 주 보기 예약 칸 둘째 줄은 "메뉴 · 시작 시각" 한 줄 — 긴 메뉴만 말줄임, 시각은 늘 보이고 끝 시각은 없다', async () => {
    setTestWidth(390);
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [
          appt({ id: 'long', customerName: '손님가', staffId: 's2', menuName: '프리미엄 리프팅 앤 수분 집중 관리', startAt: '2026-11-18T07:00:00Z' }),
          appt({ id: 'none', customerName: '손님나', staffId: 's1', startAt: '2026-11-18T07:00:00Z' }),
        ],
        blocks: [],
      }),
    );
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const card = within(wed).getByRole('button', { name: /손님가/ });
    expect(card).toHaveClass('overflow-hidden'); // 칸을 넘는 줄은 칸 안에서 잘린다
    const line = card.querySelector('[data-part="menu-time"]')!;
    expect(line).toHaveClass('whitespace-nowrap');
    expect(line.children[0]).toHaveClass('truncate');
    expect(line.children[0]).toHaveTextContent('프리미엄 리프팅 앤 수분 집중 관리');
    expect(line.children[1]).toHaveClass('shrink-0');
    expect(line.children[1]).toHaveTextContent('· 16:00');
    expect(card).not.toHaveTextContent('17:00');
    const none = within(wed).getByRole('button', { name: /손님나/ });
    expect(none.querySelector('[data-part="menu-time"]')).toHaveTextContent('메뉴 없음 · 16:00');
  });

  it('폰 월 보기: ‹ ›가 없으니 달력을 왼쪽으로 밀면 다음 달, 오른쪽으로 밀면 이전 달(#66 리뷰)', async () => {
    setTestWidth(390);
    const router = renderAt('/calendar?view=month&date=2027-02-10');
    expect(await screen.findByRole('heading', { level: 2, name: '2027년 2월' })).toBeInTheDocument();
    const grid = (await screen.findAllByRole('columnheader'))[0]!; // 요일 머리에서 밀어도 달력까지 올라간다(데이터를 받은 뒤 그려짐)
    fireEvent.touchStart(grid, { touches: [{ clientX: 300, clientY: 100 }] });
    fireEvent.touchEnd(grid, { changedTouches: [{ clientX: 150, clientY: 110 }] });
    expect(await screen.findByRole('heading', { level: 2, name: '2027년 3월' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('?view=month&date=2027-03-01'); // 달 이동은 그달 1일로
    const grid2 = (await screen.findAllByRole('columnheader'))[0]!; // 요일 머리에서 밀어도 달력까지 올라간다(데이터를 받은 뒤 그려짐)
    fireEvent.touchStart(grid2, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(grid2, { changedTouches: [{ clientX: 260, clientY: 90 }] });
    expect(await screen.findByRole('heading', { level: 2, name: '2027년 2월' })).toBeInTheDocument();
  });

  it('웹에서 담당자를 거른 뒤 폰 폭으로 바뀌면 칩이 없으니 거르기를 풀어 모든 담당자 예약을 보인다(#66 리뷰)', async () => {
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [appt({ id: 'p1', customerName: '손님가', staffId: 's1' }), appt({ id: 'p2', customerName: '손님나', staffId: 's2' })],
        blocks: [],
      }),
    );
    const chips = await screen.findByRole('radiogroup', { name: '담당자' });
    await userEvent.click(within(chips).getByRole('radio', { name: '보조' }));
    expect(screen.queryByRole('button', { name: /손님가/ })).not.toBeInTheDocument();
    act(() => setTestWidth(390));
    await waitFor(() => expect(screen.queryByRole('radiogroup', { name: '담당자' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /손님가/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /손님나/ })).toBeInTheDocument();
  });
});

describe('예약 보기 W2 — 웹 오른쪽 패널 / 폰 아래 시트 (캘린더 PR 2b)', () => {
  it('웹: 패널이 열려도 격자는 남아 있고(모달 아님), Esc로 닫히면 누른 예약 칸으로 초점이 돌아온다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const card = within(monday).getByRole('button', { name: /이서윤/ });
    await userEvent.click(card);
    const panel = await screen.findByRole('dialog', { name: '이서윤' });
    expect(panel).not.toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('region', { name: '11월 16일' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '이서윤' })).not.toBeInTheDocument());
    await waitFor(() => expect(card).toHaveFocus());
  });

  it('예정 예약: 완료·노쇼·더보기는 켜져 있고 문자 보내기는 아직 꺼짐 / 겹친 예약은 빨간 알림', async () => {
    renderAt('/calendar?date=2026-11-18');
    const friday = await screen.findByRole('region', { name: '11월 20일' });
    await userEvent.click(within(friday).getByRole('button', { name: /한예린/ }));
    const panel = await screen.findByRole('dialog', { name: '한예린' });
    expect(within(panel).getByRole('button', { name: '시술 완료' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '노쇼' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '문자 보내기' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: '더보기' })).toBeEnabled();
    expect(panel).toHaveTextContent('관리 불가 시간(14:00–16:00 원장 외출)과 겹쳐요. 예약은 그대로 있어요.');
  });

  it('"시술 완료"를 누르면 패널이 닫히고 스낵바 "완료로 표시했어요 · 되돌리기", 되돌리기는 이전 상태로(설계서 W2)', async () => {
    const seed = seedCalendar('2026-11-18');
    const appointment = seed.appointments.find((a) => a.customerName === '최유나')!;
    appointment.cleanupMin = 10;
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi(seed));
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    const strip = () => within(tuesday).getByRole('button', { name: '정리 10분 · 13:10까지' });
    expect(strip().className).toContain('var(--cal-prep-stripe)');
    await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
    const panel = await screen.findByRole('dialog', { name: '최유나' });
    await userEvent.click(within(panel).getByRole('button', { name: '시술 완료' }));
    // 카드 승인 없이 완료하면 차감·사후 문자가 없다는 확인을 한 번 거친다(QA#8).
    expect(await screen.findByRole('alertdialog', { name: '카드 승인 없이 완료할까요?' })).toHaveTextContent('지갑 차감과 사후 문자가 생기지 않아요');
    await userEvent.click(await screen.findByRole('button', { name: '완료만 하기' }));
    const card = () => within(screen.getByRole('region', { name: '11월 17일' })).getByRole('button', { name: /최유나/ });
    await waitFor(() => expect(card()).toHaveAttribute('data-status', 'completed'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '최유나' })).not.toBeInTheDocument());
    expect(await screen.findByText('완료로 표시했어요')).toBeInTheDocument();
    expect(strip().className).toContain('var(--cal-done-text)');
    await userEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(card()).toHaveAttribute('data-status', 'scheduled'));
    expect(strip().className).toContain('var(--cal-prep-stripe)');
  });

  it('완료된 예약: 배지는 positive, "상태 고치기 → 예정"도 저장되면 패널이 닫히고 스낵바', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /김하늘/ }));
    const panel = await screen.findByRole('dialog', { name: '김하늘' });
    expect(within(panel).queryByRole('button', { name: '시술 완료' })).not.toBeInTheDocument();
    // 완료 배지는 positive(초록) — 설계서 §7·§9.3(캡처의 회색과 다르면 설계서를 따른다)
    expect(within(panel).getByText('완료').closest('[class*="seed-badge__root"]')?.className).toMatch(/tone_positive/);
    await userEvent.click(within(panel).getByRole('button', { name: '상태 고치기' }));
    await userEvent.click(within(panel).getByRole('button', { name: '예정' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '김하늘' })).not.toBeInTheDocument());
    expect(await screen.findByText('예정으로 되돌렸어요')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '11월 16일' })).getByRole('button', { name: /김하늘/ })).toHaveAttribute(
      'data-status',
      'scheduled',
    );
  });

  it('웹 겹쳐 나눈 좁은 칸: 1줄은 이름 전체, 2줄은 담당자 + 배지 — 이름이 배지에 밀려 잘리지 않는다', async () => {
    renderAt(
      '/calendar?date=2026-11-18',
      createMemoryCalendarApi({
        staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
        appointments: [
          appt({ id: 'p1', customerName: '남궁서연', staffId: 's1', status: 'completed' }),
          appt({ id: 'p2', customerName: '손님나', staffId: 's2', startAt: '2026-11-18T05:30:00Z' }), // 14:30 — 겹침
        ],
        blocks: [],
      }),
    );
    const wed = await screen.findByRole('region', { name: '11월 18일' });
    const done = within(wed).getByRole('button', { name: /남궁서연/ });
    const name = done.querySelector('[data-part="name"]')!;
    expect(name.textContent).toBe('남궁서연'); // 이름 줄엔 배지가 없다
    expect(done).toHaveClass('text-xs'); // 반쪽 칸은 작은 칸 — 12px(설계서 §9.1 예외, 카본 11/22 B안)
    // 담당자 2명이면 날 칸 최소 폭 = 2 × 64px + 8 — 768px에서도 이름 전체·배지가 칸 안에(좁으면 가로로 넘김, #70 리뷰)
    const grid = wed.parentElement as HTMLElement;
    expect(grid.style.gridTemplateColumns).toContain('minmax(136px, 1fr)');
    expect(name.nextElementSibling).toHaveTextContent('원장 · 완료');
    expect(within(wed).getByRole('button', { name: /손님나/ }).querySelector('[data-part="name"]')!.nextElementSibling).toHaveTextContent(
      '보조 · 14:30',
    );
    // 칩으로 한 명만 보면 겹침이 없어 넓은 칸: 이름 + 배지 한 줄, 둘째 줄 담당자 · 메뉴 · 시각
    await userEvent.click(within(screen.getByRole('radiogroup', { name: '담당자' })).getByRole('radio', { name: '원장' }));
    const wide = within(screen.getByRole('region', { name: '11월 18일' })).getByRole('button', { name: /남궁서연/ });
    expect(wide.querySelector('[data-part="name"]')).toHaveTextContent('남궁서연완료');
    expect(wide.querySelector('[data-part="menu-time"]')).toHaveTextContent('원장 · 메뉴 없음 · 14:00–15:00');
    expect(wide).toHaveClass('text-sm'); // 넓고 1시간 칸은 14px 그대로
    expect(wide).not.toHaveClass('text-xs');
  });

  it.each(['그만두기', '확인 창 닫기', '바깥 누르기'] as const)('취소 확인에서 %s: 예약 상태를 유지하고 패널을 닫는다', async (action) => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /김하늘/ }));
    const panel = await screen.findByRole('dialog', { name: '김하늘' });
    await userEvent.click(within(panel).getByRole('button', { name: '상태 고치기' }));
    await userEvent.click(within(panel).getByRole('button', { name: '취소' }));
    const confirm = await screen.findByRole('alertdialog', { name: '11/16(월) 10:00 김하늘 님 예약을 취소할까요?' });
    if (action === '바깥 누르기') await userEvent.click(confirm.parentElement!);
    else await userEvent.click(within(confirm).getByRole('button', { name: action }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    const card = within(screen.getByRole('region', { name: '11월 16일' })).getByRole('button', { name: /김하늘/ });
    expect(card).toHaveAttribute('data-status', 'completed');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '김하늘' })).not.toBeInTheDocument());
    expect(screen.queryByText(/표시했어요|취소했어요/)).not.toBeInTheDocument(); // 바뀐 것이 없으니 스낵바도 없다
  });

  it('취소 저장 중에는 확인 창을 닫을 수 없다', async () => {
    const base = API();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const api: CalendarApi = {
      ...base,
      async setStatus(id, status) {
        await pending;
        return base.setStatus(id, status);
      },
    };
    renderAt('/calendar?date=2026-11-18', api);
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /김하늘/ }));
    const panel = await screen.findByRole('dialog', { name: '김하늘' });
    await userEvent.click(within(panel).getByRole('button', { name: '상태 고치기' }));
    await userEvent.click(within(panel).getByRole('button', { name: '취소' }));
    const confirm = await screen.findByRole('alertdialog');
    await userEvent.click(within(confirm).getByRole('button', { name: '예약 취소' }));
    expect(within(confirm).getByRole('button', { name: '그만두기' })).toBeDisabled();
    expect(within(confirm).getByRole('button', { name: '확인 창 닫기' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(confirm).toBeInTheDocument();
    finish();
    expect(await screen.findByText('예약을 취소했어요')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('취소 확인에서 "예약 취소"를 누르면 취소되어 캘린더에서 빠지고 패널이 닫힌다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /김하늘/ }));
    const panel = await screen.findByRole('dialog', { name: '김하늘' });
    await userEvent.click(within(panel).getByRole('button', { name: '상태 고치기' }));
    await userEvent.click(within(panel).getByRole('button', { name: '취소' }));
    const confirm = await screen.findByRole('alertdialog');
    await userEvent.click(within(confirm).getByRole('button', { name: '예약 취소' }));
    await waitFor(() =>
      expect(within(screen.getByRole('region', { name: '11월 16일' })).queryByRole('button', { name: /김하늘/ })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '김하늘' })).not.toBeInTheDocument());
  });

  it('취소를 예정으로 되살릴 때 같은 담당자 예약과 겹쳐도 저장하고 경고로 돌려준다(가짜 저장소, @bv/scheduling 규칙, rev.3.1)', async () => {
    const api = createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }],
      appointments: [appt({ id: 'live', customerName: '손님가' }), appt({ id: 'gone', customerName: '손님나', status: 'cancelled' })],
      blocks: [],
    });
    const r = await api.setStatus('gone', 'scheduled');
    expect(r).toMatchObject({ ok: true, value: { status: 'scheduled', warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['live'] }] } });
    expect(await api.setStatus('live', 'completed')).toMatchObject({ ok: true, value: { status: 'completed' } });
  });

  it('폰: 같은 내용이 아래 시트로 열리고, "+ 예약"은 떠 있는 버튼', async () => {
    setTestWidth(390);
    renderAt('/calendar?date=2026-11-16');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    expect(screen.getByRole('button', { name: '예약' })).toBeEnabled(); // 떠 있는 + 예약 — 시트가 열리면 뒤 화면은 가려지므로 먼저 확인
    await userEvent.click(within(monday).getByRole('button', { name: /이서윤/ }));
    const sheet = await screen.findByRole('dialog', { name: '이서윤' });
    expect(sheet).toHaveTextContent('정리 20분 · 15:20까지 일정이 잡혀요');
  });

  it('폰 시간표의 정리 시간 띠에서 해당 예약 상세가 열린다', async () => {
    setTestWidth(375);
    renderAt('/calendar?date=2026-11-16');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    const strip = within(monday).getByRole('button', { name: '정리 20분 · 15:20까지' });
    const care = within(monday).getByRole('button', { name: /이서윤/ });
    expect(strip.parentElement).toBe(care.parentElement);
    await userEvent.click(strip);
    expect(await screen.findByRole('dialog', { name: '이서윤' })).toHaveTextContent('정리 20분 · 15:20까지 일정이 잡혀요');
  });
});

describe('예약 넣기 W3', () => {
  it('폰에서 앞으로가기로 되살린 기록에서 새 입력을 열어도 정상적으로 닫힌다', async () => {
    setTestWidth(375);
    const router = renderAt('/calendar?date=2026-11-18');
    const open = async () => {
      await userEvent.click(await screen.findByRole('button', { name: '예약' }));
      return screen.findByRole('dialog', { name: '예약 넣기' });
    };
    const close = async (sheet: HTMLElement) => {
      await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument());
    };

    await close(await open());
    await act(async () => { await router.navigate(1); });
    expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument();
    await close(await open());
  });

  it('폰에서는 브라우저 뒤로가기가 보던 날짜에 머물면서 입력 시트부터 닫는다', async () => {
    setTestWidth(375);
    const router = renderAt('/calendar?date=2026-11-18');
    await userEvent.click(await screen.findByRole('button', { name: '예약' }));
    const memo = within(await screen.findByRole('dialog', { name: '예약 넣기' })).getByRole('textbox', { name: /메모/ });
    await userEvent.type(memo, '합성 메모');
    await act(async () => { await router.navigate(-1); });
    const ask = await screen.findByRole('alertdialog', { name: /닫을까요/ });
    await userEvent.click(within(ask).getByRole('button', { name: '계속 입력' }));
    expect(memo).toHaveValue('합성 메모');
    await act(async () => { await router.navigate(-1); });
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '변경 버리기' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument());
    expect(router.state.location.search).toBe('?date=2026-11-18');
  });
  it('작성 중 홈 로고를 눌러도 계속 입력하면 메모와 초점이 남고, 버리면 이동한다', async () => {
    const router = renderAt('/calendar?date=2026-11-18');
    await userEvent.click(await screen.findByRole('button', { name: '예약' }));
    const memo = within(await screen.findByRole('dialog', { name: '예약 넣기' })).getByRole('textbox', { name: /메모/ });
    await userEvent.type(memo, '합성 메모');
    const logo = () => screen.getByRole('link', { name: 'Beautiful Voice 홈' });
    await userEvent.click(logo());
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '계속 입력' }));
    expect(memo).toHaveValue('합성 메모');
    await waitFor(() => expect(memo).toHaveFocus());
    await userEvent.click(logo());
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '변경 버리기' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/home'));
  });

  /** 웹 + 예약 → 고객·날짜·시작을 채운다. 담당자는 1명이라 칸이 없다(F1-4). */
  async function openEntry(name: string, date: string, time: string, outside = false) {
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    await userEvent.type(within(sheet).getByPlaceholderText('이름 두 글자'), name);
    await userEvent.click(
      await within(sheet).findByRole('button', {
        name: new RegExp(`^${name}`),
      }),
    );
    await pickDate(sheet, date);
    await pickTime(sheet, time, outside);
    return sheet;
  }

  /** 날짜 칸을 눌러 달력 팝업에서 그날을 누른다(키보드 입력 없음, 11/22 옵마). */
  async function pickDate(sheet: HTMLElement, iso: string) {
    await userEvent.click(within(sheet).getByRole('button', { name: /달력 열기/ }));
    const [y, m, d] = iso.split('-').map(Number);
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${y}년 ${m}월 ${d}일`) }));
    await waitFor(() => expect(within(sheet).getByRole('button', { name: /달력 열기/ })).toHaveTextContent(`${m}/${d}(`));
  }

  /** 시작 칸(웹: 펼치는 목록)에서 15분 단위 시각을 고른다. */
  async function pickTime(sheet: HTMLElement, hhmm: string, outside = false) {
    await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
    if (outside) await userEvent.click(await screen.findByRole('button', { name: /^영업시간 외$/ }));
    await userEvent.click(await screen.findByRole('option', { name: new RegExp(`^${hhmm}$`) }));
    await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent(hhmm));
  }

  // 경고 네 가지를 한 테스트에 이어 붙이면 달력·목록 고르기(전체 화면 이름 계산)가 쌓여 5초 제한에 걸렸다 — 경우마다 나눈다.
  // rev.3.1(설계 12 §5-1): 막지 않는다 — 폼 안 빨간 안내를 보고 저장 버튼 하나로 그대로 저장.
  it.each([
    ['겹침', '2026-11-16', '14:30', '14:00–15:00 이서윤 님 예약과 겹쳐요.'],
    ['관리 불가', '2026-11-19', '12:00', '관리 불가 시간(12:00–13:00 점심)과 겹쳐요.'],
    ['영업시간 밖', '2026-11-19', '21:30', '영업시간(10:00–22:00) 밖이에요.'],
    ['휴무일', '2026-11-22', '12:00', '11/22(일)은 휴무일이에요.'],
  ])('%s이면 저장 버튼 위 빨간 안내를 보이고, 그대로 저장된다', async (kind, day, hhmm, text) => {
    renderAt('/calendar?date=2026-11-18');
    const sheet = await openEntry('이서윤', day, hhmm, kind === '휴무일');
    expect(within(sheet).queryByRole('radiogroup', { name: '담당자' })).not.toBeInTheDocument();
    expect(await within(sheet).findByText(text)).toBeInTheDocument();
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument());
    // 미리 보기에서 본 경고뿐이라 "새로 겹치는" 안내 없이 저장 완료만(뒤에 확정 문자 한 줄)
    expect(await screen.findByText(/^저장했어요( · 확정 문자를 보내요)?$/)).toBeInTheDocument();
  });

  it('75분 메뉴에서 −를 누르면 하한 10분까지 내려가고, 점유 줄은 스크롤 영역 밖 저장 버튼 위에 있다(QA-16·QA-09)', async () => {
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi(seedCalendar('2026-11-18'), [{ id: 'm75', name: '합성 75분', durationMin: 75, cleanupMin: 0 }]));
    const sheet = await openEntry('이서윤', '2026-11-17', '14:00');
    await userEvent.click(within(sheet).getByText('합성 75분'));
    const group = within(sheet).getByRole('group', { name: '시술 시간' });
    expect(group).toHaveTextContent('75분');
    const minus = within(group).getByRole('button', { name: '10분 줄이기' });
    for (let i = 0; i < 7; i++) await userEvent.click(minus);
    expect(group).toHaveTextContent('10분');
    expect(minus).toBeDisabled();

    const occupancy = within(sheet).getByText(/원장 일정이 잡혀요/);
    expect(occupancy.closest('[class*="overflow-y-auto"]')).toBeNull();
    expect(occupancy.compareDocumentPosition(within(sheet).getByRole('button', { name: '저장' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('메뉴 칩을 고르면 시술·정리 시간이 채워지고, 점유 미리보기가 보인다. 저장하면 캘린더에 생긴다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const sheet = await openEntry('이서윤', '2026-11-17', '14:00');
    await userEvent.click(within(sheet).getByText('리프팅 관리'));
    expect(within(sheet).getByRole('group', { name: '시술 시간' })).toHaveTextContent('90분');
    expect(within(sheet).getByRole('group', { name: '정리 시간' })).toHaveTextContent('10분');
    expect(sheet).toHaveTextContent('14:00부터 15:40까지 원장 일정이 잡혀요');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument());
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    expect(within(tuesday).getByRole('button', { name: /이서윤/ })).toHaveTextContent('14:00');
  });

  it('시작 시각은 영업시간 안과 밖을 나누고, + 예약으로 열면 시각은 비어 있다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    // 빈 칸 누르기(15분 단위로 맞춤) — 테스트에선 칸 크기가 없어 위치 계산 대신 + 예약으로 열고 기본 시각을 본다
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    // `+ 예약`은 시각을 비워 둔다(설계 06 D1) — 목록에서 골라야 채워진다.
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('시각 고르기');
    await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent).filter((text) => /^\d{2}:\d{2}$/.test(text));
    expect(options[0]).toBe('10:00'); // 가짜 데이터 영업 10~22시
    expect(options.at(-1)).toBe('21:45');
    expect(options).toHaveLength(48);
    expect(options).not.toContain('10:10');
    await userEvent.click(await screen.findByRole('button', { name: /^영업시간 외$/ }));
    expect(await screen.findByRole('option', { name: /^22:00$/ })).toBeInTheDocument();
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('시각 고르기');
    await userEvent.click(await screen.findByRole('button', { name: /^영업시간$/ }));
    await userEvent.click(await screen.findByRole('option', { name: /^10:00$/ }));
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('10:00');
    await pickTime(sheet, '22:00', true);
    await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
    expect(await screen.findByRole('option', { name: /^10:00$/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^22:00$/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: /^10:00$/ }));
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('10:00');
    expect(monday).toBeInTheDocument();
  });

  it('캘린더를 불러오는 중에 + 예약을 열어도, 담당자 1명이 도착하면 그 사람으로 정해져 저장할 수 있다(#69 리뷰)', async () => {
    const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    renderAt('/calendar?date=2026-11-18', { ...base, range: async (f, t) => (await gate, base.range(f, t)) });
    await userEvent.click(await screen.findByRole('button', { name: '예약' }));
    expect(screen.getByText('불러오는 중…')).toBeInTheDocument(); // 아직 담당자 없음
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    act(() => release());
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.type(within(sheet).getByPlaceholderText('이름 두 글자'), '이서윤');
    await userEvent.click(await within(sheet).findByRole('button', { name: /^이서윤/ }));
    // `+ 예약`은 시각을 비워 둔다(설계 06 D1) — 시각만 고르면 담당자는 도착한 1명으로 이미 정해져 있다.
    await pickTime(sheet, '10:00');
    await waitFor(() => expect(within(sheet).getByRole('button', { name: '저장' })).toBeEnabled());
  });

  it('날짜 칸에 연도를 표시하고, 달력 제목을 누르면 연도와 월을 고를 수 있다', async () => {
    renderAt('/calendar?date=2026-11-18');
    await userEvent.click(await screen.findByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    const date = within(sheet).getByRole('button', { name: /2026년.*달력 열기/ });
    expect(date).toHaveTextContent('2026년');
    await userEvent.click(date);
    // 달력 팝업은 표면색 바탕이고 열리는 페이드가 없다 — 아래 폼 글자가 비치지 않는다(QA 12/20).
    const popup = (await screen.findByRole('button', { name: '2026년 11월' })).closest('.seed-popover__content');
    expect(popup).toHaveClass('bg-surface', '[--seed-enter-opacity:1]');
    await userEvent.click(await screen.findByRole('button', { name: '2026년 11월' }));
    expect(await screen.findByRole('spinbutton', { name: '연도' })).toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: '월' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '완료' }));
    expect(screen.queryByRole('spinbutton', { name: '연도' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^2026년 11월 30일/ }));
    expect(date).toHaveTextContent('11/30(월)');
  });

  it('입력 중 다른 예약을 보면 상세를 먼저 보여 주고, 닫으면 입력을 이어 간다', async () => {
    renderAt('/calendar?date=2026-11-18');
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));

    const sheet = () => screen.getByRole('dialog', { name: '예약 넣기' });
    await userEvent.type(within(sheet()).getByRole('textbox', { name: /메모/ }), '시연 메모');
    await pickTime(sheet(), '11:00');
    await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));

    const details = await screen.findByRole('dialog', { name: '최유나' });
    expect(screen.queryByRole('dialog', { name: '예약 넣기' })).toBeNull();
    await userEvent.click(within(details).getByRole('button', { name: '닫기' }));

    const resumed = await screen.findByRole('dialog', { name: '예약 넣기' });
    expect(within(resumed).getByRole('textbox', { name: /메모/ })).toHaveValue('시연 메모');
    expect(resumed.querySelector('#entry-time')).toHaveTextContent('11:00');
  });

  it('패널이 열린 채 다른 빈 칸을 누르면 그 날짜·시각으로 바뀌고, 손으로 바꾼 뒤면 먼저 묻는다(#69 리뷰)', async () => {
    renderAt('/calendar?date=2026-11-18');
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    /** 빈 칸 누르기: jsdom엔 크기가 없어 칸 크기를 정해 주고 누른다(웹 48px/시간, 격자는 9시부터). */
    const clickEmpty = (day: string, hhmm: string) => {
      const layer = screen.getByRole('region', { name: day }).querySelector<HTMLElement>('[data-kind="empty"]')!;
      layer.getBoundingClientRect = () => ({ top: 0, left: 0, width: 100, height: 48 * 13, right: 100, bottom: 48 * 13, x: 0, y: 0, toJSON: () => ({}) });
      const min = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) - 9 * 60;
      fireEvent.click(layer, { clientX: 10, clientY: (min * 48) / 60 + 1 });
    };
    clickEmpty('11월 20일', '14:00');
    await waitFor(() => expect(within(sheet).getByRole('button', { name: /달력 열기/ })).toHaveTextContent('11/20(금)'));
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('14:00');

    await pickTime(sheet, '11:00'); // 손으로 바꿈
    clickEmpty('11월 19일', '15:00');
    const ask = await within(sheet).findByText(/새로 누른 칸\(11\/19\(목\) 15:00\)으로 바꿀까요\?/);
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('11:00'); // 묻기 전엔 그대로
    await userEvent.click(within(sheet).getByRole('button', { name: '바꾸기' }));
    await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent('15:00'));
    expect(within(sheet).getByRole('button', { name: /달력 열기/ })).toHaveTextContent('11/19(목)');
    expect(ask).not.toBeInTheDocument();
  });

  it('웹 빈 칸: 누른 날짜·시각으로 열고 담당자는 창에서 고른다. 위 담당자 필터를 골랐으면 그 담당자가 기본값(D-184)', async () => {
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi({
      staff: [{ id: 's1', name: '원장' }, { id: 's2', name: '보조' }],
      appointments: [],
      blocks: [],
    }));
    const clickRight = async (day: string) => {
      const layer = (await screen.findByRole('region', { name: day })).querySelector<HTMLElement>('[data-kind="empty"]')!;
      layer.getBoundingClientRect = () => ({ top: 0, left: 0, width: 100, height: 48 * 13, right: 100, bottom: 48 * 13, x: 0, y: 0, toJSON: () => ({}) });
      fireEvent.click(layer, { clientX: 95, clientY: 5 * 48 + 1 }); // 오른쪽 끝 — 예전엔 둘째 담당자 칸
    };
    await clickRight('11월 20일');
    let sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    await waitFor(() => expect(within(sheet).getByRole('button', { name: /달력 열기/ })).toHaveTextContent('11/20(금)'));
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('14:00');
    const staffChips = within(sheet).getByRole('radiogroup', { name: '담당자' });
    expect(within(staffChips).getByRole('radio', { name: '원장' })).not.toBeChecked();
    expect(within(staffChips).getByRole('radio', { name: '보조' })).not.toBeChecked();
    await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument());

    await userEvent.click(within(screen.getByRole('radiogroup', { name: '담당자' })).getByRole('radio', { name: '원장' }));
    await clickRight('11월 20일');
    sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    await waitFor(() => expect(within(within(sheet).getByRole('radiogroup', { name: '담당자' })).getByRole('radio', { name: '원장' })).toBeChecked());
  });

  /** 이름만 적은 새 손님을 11/17 10:00에 넣고 저장 버튼까지 누른다. */
  async function saveNameOnly(api: CalendarApi, customers: CustomerApi) {
    renderAt('/calendar?date=2026-11-18', api, customers);
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    await userEvent.type(within(sheet).getByPlaceholderText('이름 두 글자'), '나새봄');
    await userEvent.click(await within(sheet).findByRole('button', { name: '"나새봄" 새 고객으로 넣기' }));
    await pickDate(sheet, '2026-11-17');
    // `+ 예약`은 시각을 비워 둔다 — 고르기 전에는 저장할 수 없다(설계 06 D1).
    expect(within(sheet).getByRole('button', { name: '저장' })).toBeDisabled();
    await pickTime(sheet, '10:00');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    return sheet;
  }

  // 카본 12/06 결정 1·2(설계 16 W2): 명단에 없는 손님은 이름만, 메뉴·번호 없이 저장하고 메뉴가 없으면 60분.
  it('없는 이름은 "새 고객으로 넣기"로 이름만 등록해 메뉴 없이 60분으로 예약하고, 예약 보기에 "연락처 미등록"', async () => {
    const api = API();
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    const book = vi.spyOn(api, 'createAppointment');
    await saveNameOnly(api, customers);
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    const card = await waitFor(() => within(tuesday).getByRole('button', { name: /나새봄/ }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ name: '나새봄', phone: null });
    expect(book).toHaveBeenCalledTimes(1);
    expect(book.mock.calls[0]![0]).toMatchObject({ menuId: null, durationMin: 60 });

    await userEvent.click(card);
    const panel = await screen.findByRole('dialog', { name: '나새봄' });
    expect(await within(panel).findByText('연락처 미등록')).toBeInTheDocument();
  });

  it('고객만 저장되고 예약 결과를 모르면, 같은 폼에서 다시 저장할 때 고객을 또 만들지 않고 같은 예약 요청·같은 키로 확인한다', async () => {
    const api = API();
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    const book = vi.spyOn(api, 'createAppointment').mockResolvedValueOnce({ ok: false, reason: 'NETWORK' });
    const sheet = await saveNameOnly(api, customers);
    expect(await within(sheet).findByText(/고객은 등록됐어요/)).toBeInTheDocument();

    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await waitFor(() => expect(within(tuesday).getByRole('button', { name: /나새봄/ })).toBeInTheDocument());
    expect(create).toHaveBeenCalledTimes(1);
    expect(book).toHaveBeenCalledTimes(2);
    const [first, second] = book.mock.calls;
    expect(second![0]).toEqual(first![0]);
    expect(second![1]!.idempotencyKey).toBe(first![1]!.idempotencyKey);
  });

  it('예약 보기의 번호는 고객 상세 API에서 읽는다 — 번호가 있으면 번호, 못 읽으면 "미등록"이라고 하지 않는다', async () => {
    const seed = seedCalendar('2026-11-18');
    const withIds = { ...seed, appointments: seed.appointments.map((a) => ({ ...a, customerId: `c-${a.customerName}` })) };
    const customers = createMemoryCustomerApi();
    vi.spyOn(customers, 'get').mockImplementation(async (id) => {
      if (id === 'c-이서윤') return { ...(await customers.list(''))[0]!, id, name: '이서윤', phone: '01000002001', visits: null };
      throw new Error('조회 실패');
    });
    renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi(withIds), customers);
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /이서윤/ }));
    const panel = await screen.findByRole('dialog', { name: '이서윤' });
    expect(await within(panel).findByText('010-0000-2001')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '이서윤' })).not.toBeInTheDocument());

    await userEvent.click(within(monday).getByRole('button', { name: /김하늘/ }));
    const failed = await screen.findByRole('dialog', { name: '김하늘' });
    await waitFor(() => expect(customers.get).toHaveBeenCalledWith('c-김하늘'));
    expect(within(failed).queryByText('연락처 미등록')).not.toBeInTheDocument();
  });

  it('예약 보기 → 고객 상세 → 뒤로가기면 예약 보기가 다시 열린다(QA-11)', async () => {
    const seed = seedCalendar('2026-11-18');
    const withIds = { ...seed, appointments: seed.appointments.map((a) => ({ ...a, customerId: `c-${a.customerName}` })) };
    const router = renderAt('/calendar?date=2026-11-18', createMemoryCalendarApi(withIds));
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(within(monday).getByRole('button', { name: /이서윤/ }));
    const panel = await screen.findByRole('dialog', { name: '이서윤' });
    await userEvent.click(within(panel).getByRole('link', { name: /이서윤/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/customers/c-이서윤'));
    await act(async () => { await router.navigate(-1); });
    expect(await screen.findByRole('dialog', { name: '이서윤' })).toBeInTheDocument();
    // 닫으면 주소에서도 빠진다
    await userEvent.click(within(screen.getByRole('dialog', { name: '이서윤' })).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(router.state.location.search).toBe('?date=2026-11-18'));
  });
});

describe('관리 불가 시간 W4', () => {
  /** 웹 + 예약 → 세그먼트 "관리 불가 시간". */
  async function openBlock(api?: CalendarApi) {
    renderAt('/calendar?date=2026-11-18', api);
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    return sheet;
  }
  async function pick(sheet: HTMLElement, id: string, hhmm: string) {
    const trigger = sheet.querySelector<HTMLElement>(`#${id}`)!;
    await userEvent.click(trigger);
    // 시작·끝 두 목록이 모두 문서에 있어 연 목록(aria-controls) 안에서 고른다
    const list = await waitFor(() => document.getElementById(trigger.getAttribute('aria-controls')!)!);
    await userEvent.click(await within(list).findByRole('option', { name: hhmm }));
    await waitFor(() => expect(sheet.querySelector(`#${id}`)).toHaveTextContent(hhmm));
  }

  it('날짜·시작·끝을 누르기만으로 고르고, 겹치는 예약을 막지 않고 미리 알린 뒤 저장하면 그 예약에 "겹침"(R50)', async () => {
    const sheet = await openBlock();
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: '관리 불가 시간' })).toBe(sheet));
    await userEvent.click(within(sheet).getByRole('button', { name: /달력 열기/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^2026년 11월 16일/ }));
    await waitFor(() => expect(within(sheet).getByRole('button', { name: /달력 열기/ })).toHaveTextContent('11/16('));
    await pick(sheet, 'block-from', '15:30');
    await pick(sheet, 'block-to', '17:00');
    // 끝 칸의 접근성 이름은 "끝"(QA-15)
    expect(sheet.querySelector('#block-from')).toHaveAccessibleName('시작 15:30');
    expect(sheet.querySelector('#block-to')).toHaveAccessibleName('끝 17:00');
    expect(await within(sheet).findByText('이 시간에 예약 1건이 있어요')).toBeInTheDocument();
    expect(sheet).toHaveTextContent('박지민 · 16:00 수분 관리. 예약은 그대로 두고 캘린더에 겹침으로 표시해요.');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    const monday = await screen.findByRole('region', { name: '11월 16일' });
    await waitFor(() => expect(within(monday).getByRole('button', { name: /박지민/ })).toHaveAttribute('data-overlap', 'true'));
  });

  it('시작을 마감 직전으로 바꾸면 끝은 그날 마감 안에서 맞춘다(#76 리뷰)', async () => {
    const sheet = await openBlock();
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    await pick(sheet, 'block-from', '21:45');
    expect(sheet.querySelector('#block-to')).toHaveTextContent('22:00'); // 22:45가 아니라 영업 마감 22:00
  });

  it('날짜를 짧은 영업일로 바꾸면 시작·끝을 새 마감 안으로 맞춰 저장한다', async () => {
    const seed = seedCalendar('2026-11-18');
    const api = createMemoryCalendarApi({
      ...seed,
      businessHours: { ...seed.businessHours, '7': [{ open: '10:00', close: '17:00' }] },
      closures: [],
    });
    const createBlock = vi.spyOn(api, 'createBlock');
    const sheet = await openBlock(api);
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    await pick(sheet, 'block-from', '21:45');
    await userEvent.click(within(sheet).getByRole('button', { name: /달력 열기/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^2026년 11월 22일/ }));

    expect(sheet.querySelector('#block-from')).toHaveTextContent('16:45');
    expect(sheet.querySelector('#block-to')).toHaveTextContent('17:00');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    expect(createBlock).toHaveBeenCalledWith(
      expect.objectContaining({ startAt: '2026-11-22T07:45:00.000Z', endAt: '2026-11-22T08:00:00.000Z' }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it('날짜를 고른 날에 유효한 시간 후보가 없으면 저장을 막는다', async () => {
    const api = API();
    const createBlock = vi.spyOn(api, 'createBlock');
    const sheet = await openBlock(api);
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    await userEvent.click(within(sheet).getByRole('button', { name: /달력 열기/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^2026년 11월 22일/ }));
    const save = within(sheet).getByRole('button', { name: '저장' });
    expect(save).toBeDisabled();
    await userEvent.click(save);
    expect(createBlock).not.toHaveBeenCalled();
  });

  it('입력이 있으면 예약 ↔ 관리 불가를 바꾸기 전에 묻고, 계속 입력하면 그대로 둔다(#76 리뷰)', async () => {
    const sheet = await openBlock();
    const memo = within(sheet).getByRole('textbox', { name: /메모/ });
    await userEvent.type(memo, '합성 메모');
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    const ask = await screen.findByRole('alertdialog', { name: '입력한 내용이 사라져요. 관리 불가 시간으로 바꿀까요?' });
    await userEvent.click(within(ask).getByRole('button', { name: '계속 입력' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(within(sheet).getByRole('textbox', { name: /메모/ })).toHaveValue('합성 메모');
    await userEvent.click(within(sheet).getByRole('radio', { name: '관리 불가 시간' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '바꾸기' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: '관리 불가 시간' })).toBe(sheet));
  });

  it('실제 API 모드(차단 API 없음, BEA-179 전)에선 세그먼트가 꺼져 있고 "곧 열려요"', async () => {
    const sheet = await openBlock({ ...API(), supportsBlocks: undefined });
    expect(within(sheet).getByRole('radio', { name: '관리 불가 시간' })).toBeDisabled();
    expect(sheet).toHaveTextContent('관리 불가 시간 넣기는 곧 열려요.');
  });
});
