// W2 바꾸기 → W3 편집(설계 06 ①·D4, 04 Q1·D2, 05 D4·D5). 가짜 저장소에 감시를 씌워 보낸 칸·version·키를 본다. 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CalendarApiProvider, createMemoryCalendarApi, type AppointmentChange, type CalendarApi } from '@/features/calendar/api';
import { seedCalendar } from '@/features/calendar/mockData';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

function renderAt(calendar: CalendarApi, path = '/calendar?view=week&date=2026-11-18') {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CalendarApiProvider value={calendar}>
        <CustomerApiProvider value={createMemoryCustomerApi()}>
          <RouterProvider router={router} />
        </CustomerApiProvider>
      </CalendarApiProvider>
    </SessionLoaderProvider>,
  );
}

type Sent = { change: AppointmentChange; key: string | undefined };
/** 바꾸기 요청을 기록한다. replies가 있으면 차례로 그 결과를 먼저 돌려준다(저장소는 그때 안 바뀐다). */
function spied(replies: ('VERSION_CONFLICT' | 'NETWORK_AFTER_SAVE')[] = []) {
  const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
  const sent: Sent[] = [];
  const done = new Map<string, Awaited<ReturnType<CalendarApi['updateAppointment']>>>();
  const api: CalendarApi = {
    ...base,
    async updateAppointment(id, change, options) {
      const key = options?.idempotencyKey;
      sent.push({ change, key });
      if (key && done.has(key)) return done.get(key)!; // 서버처럼 같은 키는 처음 결과 재생
      const next = replies.shift();
      if (next === 'VERSION_CONFLICT') return { ok: false, reason: 'VERSION_CONFLICT' };
      const r = await base.updateAppointment(id, change, options);
      if (key) done.set(key, r);
      return next === 'NETWORK_AFTER_SAVE' ? { ok: false, reason: 'NETWORK' } : r;
    },
  };
  return { api, base, sent };
}

/** 화 11/17 최유나(11:30, 90분)를 열고 더보기 → 바꾸기. */
async function openEdit() {
  const tuesday = await screen.findByRole('region', { name: '11월 17일' });
  await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
  const panel = await screen.findByRole('dialog', { name: '최유나' });
  await userEvent.click(within(panel).getByRole('button', { name: '더보기' }));
  await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
  const sheet = await screen.findByRole('dialog', { name: '예약 바꾸기' });
  await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent('11:30'));
  return sheet;
}
async function pickTime(sheet: HTMLElement, hhmm: string) {
  await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
  await userEvent.click(await screen.findByRole('option', { name: hhmm }));
  await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent(hhmm));
}
const save = (sheet: HTMLElement) => userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
const closed = () => waitFor(() => expect(screen.queryByRole('dialog', { name: '예약 바꾸기' })).not.toBeInTheDocument());

describe('W2 바꾸기', () => {
  it('최신 상세로 채워 열고, 시각만 바꾸면 version과 startAt만 보내고 캘린더에 반영된다', async () => {
    const { api, sent } = spied();
    renderAt(api);
    const sheet = await openEdit();
    expect(within(sheet).getByPlaceholderText('이름 두 글자')).toHaveValue('최유나');
    expect(within(sheet).queryByRole('radio', { name: '관리 불가 시간' })).not.toBeInTheDocument();
    expect(within(sheet).getByRole('group', { name: '시술 시간' })).toHaveTextContent('90분');
    await pickTime(sheet, '15:00');
    await save(sheet);
    await closed();
    expect(sent).toHaveLength(1);
    // 시작 시각을 옮기면 변경 문자 스위치 값도 함께 보낸다(D-79, 기본 켬).
    expect(Object.keys(sent[0]!.change).sort()).toEqual(['sendConfirmation', 'startAt', 'version']);
    expect(sent[0]!.change.sendConfirmation).toBe(true);
    expect(sent[0]!.change.version).toBe(1);
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await waitFor(() => expect(within(tuesday).getByRole('button', { name: /최유나/ })).toHaveTextContent('15:00'));
  });

  it('메뉴 조회에 실패해도 기존 예약의 메뉴를 표시하고 메모 수정에서 유지한다', async () => {
    const seed = seedCalendar('2026-11-18');
    const existing = seed.appointments.find((item) => item.customerName === '최유나')!;
    existing.menuId = 'existing-menu';
    existing.menuName = '기존 시술';
    const api = createMemoryCalendarApi(seed);
    vi.spyOn(api, 'menus').mockRejectedValue(new Error('down'));
    const update = vi.spyOn(api, 'updateAppointment');
    renderAt(api);
    const sheet = await openEdit();
    expect(await within(sheet).findByText('현재 예약 메뉴: 기존 시술')).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: '메뉴 다시 불러오기' })).toBeInTheDocument();
    const memo = within(sheet).getByRole('textbox', { name: /메모/ });
    await userEvent.clear(memo);
    await userEvent.type(memo, '합성 메모');
    await save(sheet);
    await closed();
    expect(update.mock.calls[0]?.[1]).toEqual({ version: 1, memo: '합성 메모' });
    expect((await api.appointment(existing.id))?.menuId).toBe('existing-menu');
  });

  it('담당자 필수 매장에서 기존 미지정 예약에 유일한 담당자를 골라 시간을 바꿀 수 있다', async () => {
    const seed = seedCalendar('2026-11-18');
    const appointment = seed.appointments.find((a) => a.customerName === '최유나')!;
    appointment.staffId = null;
    const api = createMemoryCalendarApi(seed, [], { requireStaffSelection: true });
    renderAt(api);

    const sheet = await openEdit();
    const picker = within(sheet).getByRole('radiogroup', { name: '담당자' });
    expect(within(picker).getByRole('radio', { name: '미지정' })).toBeChecked();
    await pickTime(sheet, '15:00');
    await userEvent.click(within(picker).getByRole('radio', { name: '원장' }));
    await save(sheet);
    await closed();
    expect(await api.appointment(appointment.id)).toMatchObject({
      staffId: 's1',
      startAt: '2026-11-17T06:00:00.000Z',
    });
  });

  it('바꾼 것 없이 닫으면 예약 보기(W2)로 돌아오고, 바꾼 뒤 닫으면 먼저 묻는다', async () => {
    renderAt(spied().api);
    let sheet = await openEdit();
    await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
    expect(await screen.findByRole('dialog', { name: '최유나' })).toBeInTheDocument();
    sheet = await (async () => {
      const panel = screen.getByRole('dialog', { name: '최유나' });
      await userEvent.click(within(panel).getByRole('button', { name: '더보기' }));
      await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
      const s = await screen.findByRole('dialog', { name: '예약 바꾸기' });
      await waitFor(() => expect(s.querySelector('#entry-time')).toHaveTextContent('11:30'));
      return s;
    })();
    await pickTime(sheet, '15:00');
    await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
    expect(await screen.findByRole('alertdialog', { name: '입력한 내용이 저장되지 않았어요. 닫을까요?' })).toBeInTheDocument();
  });

  it('바꾸기 중에 + 예약을 눌러도 편집 폼을 바꾸지 않는다 — 바꾼 입력이 사라지지 않는다(#77 리뷰)', async () => {
    renderAt(spied().api);
    const sheet = await openEdit();
    await pickTime(sheet, '15:00');
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    expect(screen.getByRole('dialog', { name: '예약 바꾸기' })).toBe(sheet);
    expect(screen.queryByRole('dialog', { name: '예약 넣기' })).not.toBeInTheDocument();
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('15:00');
  });

  it('영업시간 밖으로 옮기면 미리 보기(자기 자신은 빼고)로 빨간 안내를 보이고, 그대로 저장한다(rev.3.1)', async () => {
    const { api, sent } = spied();
    renderAt(api);
    const sheet = await openEdit();
    await pickTime(sheet, '21:30');
    expect(await within(sheet).findByText('영업시간(10:00–22:00) 밖이에요.')).toBeInTheDocument();
    expect(within(sheet).queryByText(/예약과 겹쳐요/)).not.toBeInTheDocument();
    await save(sheet);
    await closed();
    expect(sent).toHaveLength(1);
    expect(await screen.findByText(/^저장했어요/)).toBeInTheDocument();
  });

  it('409면 입력을 두고 최신 값을 불러온 뒤, 새 version·새 키로 다시 저장한다', async () => {
    const { api, base, sent } = spied(['VERSION_CONFLICT']);
    renderAt(api);
    const sheet = await openEdit();
    await pickTime(sheet, '15:00');
    // 그사이 다른 곳에서 메모를 고쳤다(version 1 → 2).
    const other = await base.appointment((await base.range('2026-11-17', '2026-11-17')).appointments[0]!.id);
    await base.updateAppointment(other!.id, { version: 1, memo: '다른 곳에서 고침' });
    await save(sheet);
    const alert = await within(sheet).findByRole('alert');
    expect(alert).toHaveTextContent('그사이 다른 곳에서 이 예약이 바뀌었어요.');
    await userEvent.click(within(alert).getByRole('button', { name: '최신 값 불러오기' }));
    expect(await within(sheet).findByText(/최신 값: 11\/17\(화\) 11:30/)).toBeInTheDocument();
    expect(sheet.querySelector('#entry-time')).toHaveTextContent('15:00');
    await save(sheet);
    await closed();
    expect(sent.map((s) => s.change.version)).toEqual([1, 2]);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    // 손대지 않은 메모는 최신 값으로 맞춰져 다시 보내지 않는다 — 다른 곳의 변경을 덮지 않는다(#77 리뷰).
    expect(Object.keys(sent[1]!.change).sort()).toEqual(['sendConfirmation', 'startAt', 'version']);
    expect((await base.appointment(other!.id))?.memo).toBe('다른 곳에서 고침');
  });

  it('저장된 뒤 응답만 유실되면, 다시 저장은 같은 요청·같은 키로 확인한다', async () => {
    const { api, sent } = spied(['NETWORK_AFTER_SAVE']);
    renderAt(api);
    const sheet = await openEdit();
    await pickTime(sheet, '15:00');
    await save(sheet);
    expect(await within(sheet).findByRole('alert')).toHaveTextContent('바꾼 내용이 저장됐는지 확인하지 못했어요.');
    await save(sheet);
    await closed();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });
});

describe('되돌릴 수 있는 예약의 메뉴 고르기(D-148)', () => {
  // 최유나 11:30은 메뉴가 비어 있고 시술 90분·정리 0분이다.
  const MENUS = [
    { id: 'same', name: '같은 시간 메뉴', durationMin: 90, cleanupMin: 0 },
    { id: 'long', name: '긴 메뉴', durationMin: 120, cleanupMin: null },
    { id: 'half', name: '정리 안 정한 메뉴', durationMin: 90, cleanupMin: null },
    { id: 'full', name: '정리 있는 메뉴', durationMin: 120, cleanupMin: 10 },
  ];
  const NOTICE = '시술 시간도 바뀌어 되돌리기가 막혀요';
  const HOUR = 3_600_000;
  /** menuId를 주면 최유나 예약에 그 메뉴가 이미 붙어 있다. */
  async function openRevertible(until: string | null, menuId?: string) {
    const seed = seedCalendar('2026-11-18');
    if (menuId) Object.assign(seed.appointments.find((item) => item.customerName === '최유나')!, { menuId, menuName: MENUS.find((m) => m.id === menuId)!.name });
    const base = createMemoryCalendarApi(seed, MENUS);
    const update = vi.spyOn(base, 'updateAppointment');
    renderAt({ ...base, revertibleUntil: async () => until });
    return { sheet: await openEdit(), update };
  }
  const pickMenu = (sheet: HTMLElement, name: string) => userEvent.click(within(sheet).getByRole('radio', { name }));

  it('메뉴 기본값으로 시술 시간이 바뀌면 안내 한 줄을 보이고, 저장은 막지 않는다', async () => {
    const { sheet, update } = await openRevertible(new Date(Date.now() + 5 * HOUR).toISOString());
    expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument();
    await pickMenu(sheet, '긴 메뉴');
    expect(await within(sheet).findByText(NOTICE)).toBeInTheDocument();
    await save(sheet);
    await closed();
    expect(update.mock.calls[0]![1]).toMatchObject({ menuId: 'long', durationMin: 120 });
  });

  it('시술·정리 시간이 그대로인 메뉴면 안내가 없다. 시간이 바뀌는 메뉴로 바꾸면 그때 보인다', async () => {
    const { sheet } = await openRevertible(new Date(Date.now() + 5 * HOUR).toISOString());
    await pickMenu(sheet, '같은 시간 메뉴');
    await waitFor(() => expect(within(sheet).getByRole('radio', { name: '같은 시간 메뉴' })).toBeChecked());
    expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument();
    await pickMenu(sheet, '긴 메뉴');
    expect(await within(sheet).findByText(NOTICE)).toBeInTheDocument();
  });

  it('원래 메뉴로 돌아와도 다른 메뉴가 넣은 정리 시간이 남아 있으면 안내를 유지하고, 시간이 원래대로면 숨긴다', async () => {
    const { sheet } = await openRevertible(new Date(Date.now() + 5 * HOUR).toISOString(), 'half');
    const cleanup = within(sheet).getByRole('group', { name: '정리 시간' });
    await pickMenu(sheet, '정리 있는 메뉴');
    expect(await within(sheet).findByText(NOTICE)).toBeInTheDocument();
    // 원래 메뉴는 정리 시간을 안 정해서 10분이 남는다(시술 시간만 90분으로 돌아온다).
    await pickMenu(sheet, '정리 안 정한 메뉴');
    await waitFor(() => expect(within(sheet).getByRole('group', { name: '시술 시간' })).toHaveTextContent('90분'));
    expect(cleanup).toHaveTextContent('10분');
    expect(within(sheet).getByText(NOTICE)).toBeInTheDocument();
    await pickMenu(sheet, '같은 시간 메뉴');
    await waitFor(() => expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument());
    await pickMenu(sheet, '정리 안 정한 메뉴');
    await waitFor(() => expect(within(sheet).getByRole('radio', { name: '정리 안 정한 메뉴' })).toBeChecked());
    expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('메뉴를 고르지 않고 시술 시간만 직접 고치면 안내가 없다(메뉴를 골라 바뀔 때의 안내)', async () => {
    const { sheet } = await openRevertible(new Date(Date.now() + 5 * HOUR).toISOString());
    const duration = within(sheet).getByRole('group', { name: '시술 시간' });
    await userEvent.click(within(duration).getByRole('button', { name: /분 늘리기/ }));
    await waitFor(() => expect(duration).not.toHaveTextContent('90분'));
    expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it.each([
    ['되돌리기 대상이 아닌 예약', null],
    ['기한이 지난 예약', new Date(Date.now() - HOUR).toISOString()],
  ])('%s은 시간이 바뀌는 메뉴를 골라도 안내가 없다', async (_label, until) => {
    const { sheet } = await openRevertible(until);
    await pickMenu(sheet, '긴 메뉴');
    await waitFor(() => expect(within(sheet).getByRole('group', { name: '시술 시간' })).toHaveTextContent('120분'));
    expect(within(sheet).queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

// 12/21 사용자 QA: 폰에서 [바꾸기]를 누르면 상세가 그대로 남고 버튼만 회색으로 멈췄다 — 편집창이 뒤로가기 기록을
// 아직 예약이 열린 주소로 넣어 상세가 다시 열렸다. 주소에서 예약이 빠진 뒤에 편집을 연다.
it('폰: [바꾸기]를 누르면 상세가 닫히고 예약 바꾸기 시트가 열린다', async () => {
  setTestWidth(390);
  renderAt(createMemoryCalendarApi(seedCalendar('2026-11-18')), '/calendar?view=week&date=2026-11-17');
  const tuesday = await screen.findByRole('region', { name: '11월 17일' });
  await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
  const panel = await screen.findByRole('dialog', { name: '최유나' });
  await userEvent.click(within(panel).getByRole('button', { name: '더보기' }));
  await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
  const sheet = await screen.findByRole('dialog', { name: '예약 바꾸기' });
  await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent('11:30'));
  expect(screen.queryByRole('dialog', { name: '최유나' })).not.toBeInTheDocument();
});
