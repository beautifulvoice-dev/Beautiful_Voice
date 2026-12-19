// 손 입력 확정 문자 스위치(M7-F2, D-34·D-114)·시간 옮길 때 변경 문자(D-79)·이름만 적은 새 손님 번호 칸(AC-M6-15). 합성 데이터만.
import type { AppointmentSaved } from '@bv/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CalendarApiProvider, createMemoryCalendarApi, type AppointmentChange, type CalendarApi, type NewAppointment } from '@/features/calendar/api';
import { confirmationSmsText } from '@/features/calendar/bookingText';
import { createHttpCalendarApi } from '@/features/calendar/httpApi';
import { seedCalendar } from '@/features/calendar/mockData';
import { createMemoryCustomerApi, CustomerApiProvider, type CustomerApi } from '@/features/customers/api';
import { createHttp } from '@/lib/http';
import { routes } from '@/routes';

function renderAt(calendar: CalendarApi, customers: CustomerApi = createMemoryCustomerApi(), date = '2026-11-18') {
  const router = createMemoryRouter(routes, { initialEntries: [`/calendar?view=week&date=${date}`] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CalendarApiProvider value={calendar}>
        <CustomerApiProvider value={customers}>
          <RouterProvider router={router} />
        </CustomerApiProvider>
      </CalendarApiProvider>
    </SessionLoaderProvider>,
  );
}

/** 새 예약·바꾸기 요청을 기록하는 가짜 저장소. 겹침 경고는 빼서 저장 안내에 문자 한 줄만 남긴다. */
function recording(rules?: Parameters<typeof createMemoryCalendarApi>[2]) {
  const seed = seedCalendar('2026-11-18');
  // 바꾸기 예시 손님(최유나)에게 합성 번호를 준다 — 가짜 저장소는 예약의 번호로 문자 결과를 정한다.
  for (const a of seed.appointments) if (a.customerName === '최유나') a.customerPhone = '01000001002';
  const base = createMemoryCalendarApi(seed, undefined, rules);
  const created: NewAppointment[] = [];
  const changed: AppointmentChange[] = [];
  const api: CalendarApi = {
    ...base,
    previewWarnings: async () => [],
    async createAppointment(input, options) {
      created.push(input);
      const r = await base.createAppointment(input, options);
      return r.ok ? { ok: true, value: { ...r.value, warnings: [] } } : r;
    },
    async updateAppointment(id, change, options) {
      changed.push(change);
      const r = await base.updateAppointment(id, change, options);
      return r.ok ? { ok: true, value: { ...r.value, warnings: [] } } : r;
    },
  };
  return { api, created, changed };
}

async function openSheet() {
  await screen.findByRole('region', { name: '11월 16일' });
  await userEvent.click(screen.getByRole('button', { name: '예약' }));
  return screen.findByRole('dialog', { name: '예약 넣기' });
}
async function pickCustomer(sheet: HTMLElement, name: string, newCustomer = false) {
  await userEvent.type(within(sheet).getByPlaceholderText('이름 두 글자'), name);
  await userEvent.click(await within(sheet).findByRole('button', { name: newCustomer ? `"${name}" 새 고객으로 넣기` : new RegExp(`^${name}`) }));
}
async function pickTime(sheet: HTMLElement, hhmm: string) {
  await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
  await userEvent.click(await screen.findByRole('option', { name: hhmm }));
  await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent(hhmm));
}
const save = (sheet: HTMLElement) => userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
const gone = (name: string) => waitFor(() => expect(screen.queryByRole('dialog', { name })).not.toBeInTheDocument());

describe('새 예약의 확정 문자 스위치(M7-F2, D-34)', () => {
  it('기본 켬: 건드리지 않고 저장하면 sendConfirmation true로 보내고 "확정 문자를 보내요"를 알린다(AC-M7-3)', async () => {
    const { api, created } = recording();
    renderAt(api);
    const sheet = await openSheet();
    await pickCustomer(sheet, '이서윤');
    await pickTime(sheet, '15:00');
    expect(within(sheet).getByRole('switch', { name: '확정 문자 보내기' })).toBeChecked();
    await save(sheet);
    await gone('예약 넣기');
    expect(created[0]!.sendConfirmation).toBe(true);
    expect(await screen.findByText('저장했어요 · 확정 문자를 보내요')).toBeInTheDocument();
  });

  it('끄고 저장하면 false로 보내고 문자 안내는 없다', async () => {
    const { api, created } = recording();
    renderAt(api);
    const sheet = await openSheet();
    await pickCustomer(sheet, '이서윤');
    await pickTime(sheet, '15:00');
    await userEvent.click(within(sheet).getByRole('switch', { name: '확정 문자 보내기' }));
    await save(sheet);
    await gone('예약 넣기');
    expect(created[0]!.sendConfirmation).toBe(false);
    expect(await screen.findByText('저장했어요')).toBeInTheDocument();
  });
});

describe('예약장 옮기는 중이면 확정 문자 스위치가 꺼진 채 열린다(D-173)', () => {
  const moving = { requireStaffSelection: false, ledgerMoveUntil: new Date(Date.now() + 86_400_000).toISOString() };

  it('건드리지 않고 저장하면 false로 보내고, 원장이 켜면 true로 보낸다', async () => {
    const { api, created } = recording(moving);
    renderAt(api);
    let sheet = await openSheet();
    await pickCustomer(sheet, '이서윤');
    await pickTime(sheet, '15:00');
    expect(within(sheet).getByRole('switch', { name: '확정 문자 보내기' })).not.toBeChecked();
    await save(sheet);
    await gone('예약 넣기');
    expect(created[0]!.sendConfirmation).toBe(false);

    sheet = await openSheet();
    await pickCustomer(sheet, '이서윤');
    await pickTime(sheet, '16:00');
    await userEvent.click(within(sheet).getByRole('switch', { name: '확정 문자 보내기' }));
    await save(sheet);
    await gone('예약 넣기');
    expect(created[1]!.sendConfirmation).toBe(true);
  });

  it('꺼지는 시각이 지났으면 다시 기본 켬', async () => {
    const { api } = recording({ requireStaffSelection: false, ledgerMoveUntil: new Date(Date.now() - 60_000).toISOString() });
    renderAt(api);
    const sheet = await openSheet();
    await pickCustomer(sheet, '이서윤');
    await pickTime(sheet, '15:00');
    expect(within(sheet).getByRole('switch', { name: '확정 문자 보내기' })).toBeChecked();
  });
});

describe('이름만 적은 새 손님의 번호 칸(AC-M6-15·D-114)', () => {
  it('번호를 넣으면 숫자만 고객에 저장되고 확정 문자가 나간다', async () => {
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    const { api } = recording();
    renderAt(api, customers);
    const sheet = await openSheet();
    await pickCustomer(sheet, '합성새손', true);
    await userEvent.type(within(sheet).getByRole('textbox', { name: /전화번호/ }), '010-1234-5678');
    expect(within(sheet).queryByText('번호가 없어 문자는 건너뛰어요.')).not.toBeInTheDocument();
    await pickTime(sheet, '15:00');
    await save(sheet);
    await gone('예약 넣기');
    expect(create.mock.calls[0]![0]).toMatchObject({ name: '합성새손', phone: '01012345678' });
    expect(await screen.findByText('저장했어요 · 확정 문자를 보내요')).toBeInTheDocument();
  });

  it('번호를 비우면 번호 없는 고객으로 저장하고 "번호가 없어 확정 문자는 안 보내요"', async () => {
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    renderAt(recording().api, customers);
    const sheet = await openSheet();
    await pickCustomer(sheet, '합성새손', true);
    expect(within(sheet).getByText('번호가 없어 문자는 건너뛰어요.')).toBeInTheDocument();
    await pickTime(sheet, '15:00');
    await save(sheet);
    await gone('예약 넣기');
    expect(create.mock.calls[0]![0]).toMatchObject({ name: '합성새손', phone: null });
    expect(await screen.findByText('저장했어요 · 번호가 없어 확정 문자는 안 보내요')).toBeInTheDocument();
  });

  it('새 손님 A에 번호를 적은 뒤 이름을 바꿔 새 손님 B를 고르면 번호 칸은 비고, B는 번호 없이 등록된다(#276 리뷰)', async () => {
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    renderAt(recording().api, customers);
    const sheet = await openSheet();
    await pickCustomer(sheet, '합성새손', true);
    await userEvent.type(within(sheet).getByRole('textbox', { name: /전화번호/ }), '010-1234-5678');
    const nameBox = within(sheet).getByPlaceholderText('이름 두 글자');
    await userEvent.clear(nameBox);
    await pickCustomer(sheet, '합성다른손', true);
    expect(within(sheet).getByRole('textbox', { name: /전화번호/ })).toHaveValue('');
    await pickTime(sheet, '15:00');
    await save(sheet);
    await gone('예약 넣기');
    expect(create.mock.calls[0]![0]).toMatchObject({ name: '합성다른손', phone: null });
    expect(await screen.findByText('저장했어요 · 번호가 없어 확정 문자는 안 보내요')).toBeInTheDocument();
  });

  it('형식이 틀린 번호는 고객도 예약도 만들지 않고 알린다', async () => {
    const customers = createMemoryCustomerApi();
    const create = vi.spyOn(customers, 'create');
    const { api, created } = recording();
    renderAt(api, customers);
    const sheet = await openSheet();
    await pickCustomer(sheet, '합성새손', true);
    await userEvent.type(within(sheet).getByRole('textbox', { name: /전화번호/ }), '12');
    await pickTime(sheet, '15:00');
    await save(sheet);
    expect(await within(sheet).findByRole('alert')).toHaveTextContent('전화번호 형식을 확인해 주세요.');
    expect(create).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });
});

describe('바꾸기에서 시간을 옮길 때 변경 문자(D-79)', () => {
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

  it('시작 시각을 옮겨야 스위치가 보이고, 끄고 저장하면 false로 보낸다', async () => {
    const { api, changed } = recording();
    renderAt(api);
    const sheet = await openEdit();
    expect(within(sheet).queryByRole('switch', { name: '변경 문자 보내기' })).not.toBeInTheDocument();
    await pickTime(sheet, '15:00');
    const toggle = within(sheet).getByRole('switch', { name: '변경 문자 보내기' });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await save(sheet);
    await gone('예약 바꾸기');
    expect(changed[0]).toMatchObject({ startAt: expect.any(String), sendConfirmation: false });
    expect(await screen.findByText('저장했어요')).toBeInTheDocument();
  });

  it('켠 채로 옮기면 "변경 문자를 보내요", 메모만 고치면 스위치 값을 보내지 않는다', async () => {
    const { api, changed } = recording();
    renderAt(api);
    let sheet = await openEdit();
    await pickTime(sheet, '15:00');
    await save(sheet);
    await gone('예약 바꾸기');
    expect(changed[0]!.sendConfirmation).toBe(true);
    expect(await screen.findByText('저장했어요 · 변경 문자를 보내요')).toBeInTheDocument();

    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
    const panel = await screen.findByRole('dialog', { name: '최유나' });
    await userEvent.click(within(panel).getByRole('button', { name: '더보기' }));
    await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
    sheet = await screen.findByRole('dialog', { name: '예약 바꾸기' });
    await waitFor(() => expect(sheet.querySelector('#entry-time')).toHaveTextContent('15:00'));
    await userEvent.type(within(sheet).getByRole('textbox', { name: /메모/ }), '합성 메모');
    expect(within(sheet).queryByRole('switch', { name: '변경 문자 보내기' })).not.toBeInTheDocument();
    await save(sheet);
    await gone('예약 바꾸기');
    expect(changed[1]).not.toHaveProperty('sendConfirmation');
  });
});

describe('확정 문자 안내 문구·실제 창구', () => {
  it('이유마다 한 줄, 원장이 끈 것은 알리지 않는다. 밤이면 보낼 시각', () => {
    expect(confirmationSmsText(undefined, 'booking')).toBeNull();
    expect(confirmationSmsText({ willSend: false, reason: 'turned_off', scheduledAt: null }, 'booking')).toBeNull();
    expect(confirmationSmsText({ willSend: false, reason: 'opted_out', scheduledAt: null }, 'change')).toBe('수신 거부 손님이라 변경 문자는 안 보내요');
    expect(confirmationSmsText({ willSend: false, reason: 'missing_owner_phone', scheduledAt: null }, 'booking'))
      .toBe('설정에 원장 연락 번호가 없어 확정 문자는 안 보내요');
    expect(confirmationSmsText({ willSend: true, reason: null, scheduledAt: '2026-12-11T23:00:00.000Z' }, 'booking'))
      .toBe('확정 문자는 밤이라 아침 8시에 보내요');
    expect(confirmationSmsText({ willSend: true, reason: null, scheduledAt: '2026-12-12T01:10:00.000Z' }, 'change'))
      .toBe('변경 문자는 12/12(토) 10:10에 보내요');
  });

  it('실제 창구는 스위치를 본문에 싣고, 공통 응답 옆의 confirmationSms를 읽는다', async () => {
    const bodies: unknown[] = [];
    const saved: AppointmentSaved = {
      id: 'a-new', version: 1, createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z', customerId: 'c1', menuId: null,
      staffId: null, startAt: '2026-11-20T05:00:00.000Z', durationMin: 60, cleanupMin: 10, prepMin: 10, memo: null, status: 'scheduled',
      customerName: '합성 손님', menuName: null, blockedBy: [], overlappingAppointmentIds: [], warnings: [],
    };
    const http = createHttp(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const { warnings, ...appointment } = saved;
      const data = { appointment, warnings, confirmationSms: { willSend: false, reason: 'missing_phone', scheduledAt: null } };
      return new Response(JSON.stringify({ success: true, data, error: null }), {
        status: 201, headers: { 'Content-Type': 'application/vnd.beautifulvoice.envelope+json' },
      });
    });
    const api = createHttpCalendarApi(http);
    const r = await api.createAppointment({
      customerId: 'c1', customerName: '합성 손님', customerPhone: null, menuName: null, staffId: null,
      startAt: saved.startAt, durationMin: 60, cleanupMin: 10, memo: null, sendConfirmation: true,
    });
    expect(bodies[0]).toMatchObject({ customerId: 'c1', sendConfirmation: true });
    expect(r.ok && r.value.confirmationSms).toEqual({ willSend: false, reason: 'missing_phone', scheduledAt: null });
  });
});
