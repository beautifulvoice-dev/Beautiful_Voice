// 설계 04 보강·05 D3·D5: 캘린더 실제 어댑터(조회·설정 실패 분리·담당자 열·상태 version·재시도 키·거부 이유). 합성 데이터만.
// 응답은 공통 응답({ success, data, error }) — 예약 목록 말고는 Accept로 고른다.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CalendarApiProvider, createMemoryCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { rejectText } from '@/features/calendar/bookingText';
import { createHttpCalendarApi } from '@/features/calendar/httpApi';
import { seedCalendar } from '@/features/calendar/mockData';
import { createHttp, NetworkError, type Fetcher } from '@/lib/http';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

type Reply = Response | Error | ((url: string) => Response | Promise<Response>);
interface Sent {
  url: string;
  method: string;
  key: string | undefined;
  accept: string;
  body: unknown;
}
function fake(replies: Record<string, Reply[]>) {
  const sent: Sent[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const method = init.method ?? 'GET';
    const headers = init.headers as Record<string, string>;
    sent.push({ url, method, key: headers['Idempotency-Key'], accept: headers.Accept!, body: init.body ? JSON.parse(init.body as string) : undefined });
    const route = `${method} ${url.split('?')[0]!.replace(/^\/api/, '')}`;
    const next = replies[route]?.shift();
    if (!next) throw new Error(`준비한 응답이 없다: ${route}`);
    if (typeof next === 'function') return next(url);
    if (!(next instanceof Response)) throw next;
    return next;
  };
  return { api: createHttpCalendarApi(createHttp(fetcher)), sent };
}
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const env = (status: number, data: unknown) =>
  new Response(JSON.stringify({ success: true, data, error: null }), { status, headers: { 'Content-Type': ENVELOPE } });
const fail = (status: number, code: string, details: unknown = {}) =>
  new Response(JSON.stringify({ success: false, data: null, error: { code, message: '서버 문구', details } }), { status, headers: { 'Content-Type': ENVELOPE } });
const meta = { createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };
const staff = (id: string, active = true) => ({ id, name: `합성 ${id}`, active, version: 1, ...meta });
const appt = (id: string, over: Record<string, unknown> = {}) => ({
  id, customerId: 'c1', customerName: '합성 고객', menuId: null, menuName: null, staffId: 's1',
  startAt: '2026-12-01T01:00:00.000Z', durationMin: 60, cleanupMin: 10, prepMin: 10, memo: null, status: 'scheduled', version: 1, blockedBy: [],
  overlappingAppointmentIds: [], ...meta, ...over,
});
/** 예약 쓰기 응답 data.{appointment, warnings}. */
const saved = (id: string, { warnings = [], ...over }: Record<string, unknown> = {}) => env(200, { appointment: appt(id, over), warnings });
const one = (id: string, over: Record<string, unknown> = {}) => env(200, { appointment: appt(id, over) });
const blocksPage = (rows: unknown[] = [], nextCursor: string | null = null) => env(200, { calendarBlocks: rows, nextCursor });
const staffList = (rows: unknown[]) => env(200, { staff: rows });
const noClosures = () => env(200, { closures: [] });
const hours = { businessHours: { '2': [{ open: '10:00', close: '20:00' }] } };

const block = { id: 'b1', startAt: '2026-12-01T01:00:00Z', endAt: '2026-12-01T02:00:00Z', allStaff: true, staffIds: [], memo: '합성 차단', version: 1, ...meta };
const appointments = (rows: unknown[] = [], nextCursor: string | null = null) =>
  json(200, { success: true, data: { appointments: rows, nextCursor }, error: null });
const defaults = () => ({
  'GET /appointments': [appointments([appt('a1')])],
  'GET /staff': [staffList([staff('s1')])],
  'GET /calendar-blocks': [blocksPage([block])],
  'GET /settings/business-hours': [env(200, hours)],
  'GET /closures': [noClosures()],
});

describe('캘린더 조회', () => {
  it('집계 없이 예약·차단의 커서를 잇고 비활성 담당자 표시 기준을 유지한다', async () => {
    const { api, sent } = fake({
      ...defaults(),
      'GET /appointments': [appointments([appt('a1')], 'a-next'), appointments([
        appt('a2', { staffId: 'off-shown' }), appt('a3', { staffId: 'off-cancelled', status: 'cancelled' }),
      ])],
      'GET /staff': [staffList([staff('s1'), staff('off-shown', false), staff('off-cancelled', false)])],
      'GET /calendar-blocks': [blocksPage([], 'b-next'), blocksPage([block])],
    });
    const data = await api.range('2026-11-30', '2026-12-06');
    const range = 'from=2026-11-30&to=2026-12-06';
    expect(sent.map(({ url }) => url)).toEqual(expect.arrayContaining([
      `/api/appointments?${range}&limit=100&includeUnlinked=true`,
      `/api/appointments?${range}&cursor=a-next&limit=100&includeUnlinked=true`,
      `/api/calendar-blocks?${range}&cursor=b-next&limit=100`,
      '/api/staff?includeInactive=true',
    ]));
    expect(sent.some(({ url }) => url.includes('/calendar?'))).toBe(false);
    // 매장은 세션이 정한다(ADR-0009) — 매장 id 주소를 쓰지 않는다.
    expect(sent.some(({ url }) => url.includes('/shops/'))).toBe(false);
    expect(data.staff.map((s) => s.id)).toEqual(['s1', 'off-shown']);
    expect(data.appointments.map((a) => a.status)).toEqual(['scheduled', 'scheduled', 'cancelled']);
    expect(data.blocks.map((b) => b.id)).toEqual(['b1']);
  });

  it('목록·상세가 고객 없는 네이버 예약 표시 이름을 보존한다', async () => {
    const guest = { customerId: null, customerName: '합성네이버손님' };
    const { api, sent } = fake({
      'GET /appointments': [appointments([appt('guest', guest)])],
      'GET /appointments/guest': [one('guest', guest)],
    });
    await expect(api.reads!.appointments('2026-12-01', '2026-12-01')).resolves.toMatchObject([guest]);
    await expect(api.appointment('guest')).resolves.toMatchObject(guest);
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/appointments?from=2026-12-01&to=2026-12-01&limit=100&includeUnlinked=true',
      '/api/appointments/guest?includeUnlinked=true',
    ]);
  });

  it.each(['appointments', 'blocks'] as const)('%s 다음 페이지 실패는 전체 목록 성공으로 취급하지 않는다', async (resource) => {
    const { api } = fake({
      'GET /appointments': [appointments([appt('a1')], 'next'), json(503, { success: false, data: null, error: { code: 'UNAVAILABLE' } })],
      'GET /calendar-blocks': [blocksPage([block], 'next'), fail(503, 'UNAVAILABLE')],
    });
    await expect(api.reads![resource]('2026-12-01', '2026-12-01')).rejects.toMatchObject({ status: 503, code: 'UNAVAILABLE' });
  });

  it.each([
    [[{ weekday: 4, windows: [{ open: '09:00', close: '18:00' }] }], { 4: [{ open: '09:00', close: '18:00' }] }],
    [[], {}],
    [null, null],
  ])('요일 배열을 우선 읽고 빈 배열과 미설정을 구분한다 (%j)', async (businessHoursByDay, expected) => {
    const { api } = fake({
      ...defaults(),
      'GET /calendar-blocks': [blocksPage()],
      'GET /settings/business-hours': [env(200, { ...hours, businessHoursByDay })],
      'GET /closures': [noClosures()],
    });
    const data = await api.range('2026-12-01', '2026-12-01');
    expect(data.businessHours).toEqual(expected);
    expect(data.blocksUnavailable).toBeUndefined();
  });

  it('2단계 모양(businessHours = 요일 배열 하나)도 요일 키로 바꿔 읽는다(#209 1단계)', async () => {
    const { api } = fake({
      ...defaults(),
      'GET /calendar-blocks': [blocksPage()],
      'GET /settings/business-hours': [env(200, { businessHours: [{ weekday: 2, windows: [{ open: '10:00', close: '20:00' }] }] })],
      'GET /closures': [noClosures()],
    });
    expect((await api.range('2026-12-01', '2026-12-01')).businessHours).toEqual({ 2: [{ open: '10:00', close: '20:00' }] });
  });
});

describe('상태 바꾸기', () => {
  it('읽은 version으로 취소하고, 되돌리기는 방금 저장한 version으로 보낸다', async () => {
    const { api, sent } = fake({
      ...defaults(),
      'GET /appointments': [appointments([appt('a1', { version: 4 })])],
      'PATCH /appointments/a1': [saved('a1', { status: 'cancelled', version: 5 }), saved('a1', { version: 6 })],
    });
    await api.range('2026-12-01', '2026-12-01');
    expect(await api.setStatus('a1', 'cancelled')).toMatchObject({ ok: true, value: { status: 'cancelled', version: 5 } });
    expect(await api.setStatus('a1', 'scheduled')).toMatchObject({ ok: true, value: { status: 'scheduled', version: 6 } });
    const patches = sent.filter((s) => s.method === 'PATCH');
    expect(patches.map(({ url }) => url)).toEqual(Array(2).fill('/api/appointments/a1'));
    expect(sent.some(({ url }) => url.endsWith('/status'))).toBe(false);
    expect(patches.map((s) => s.body)).toEqual([{ version: 4, status: 'cancelled' }, { version: 5, status: 'scheduled' }]);
    expect(patches[0]!.key).toBeTruthy();
    expect(patches[1]!.key).not.toBe(patches[0]!.key);
  });

  it('처음 보는 예약은 상세를 읽고, 응답을 못 받으면 NETWORK → 같은 요청은 같은 키로 다시, 거절은 이유로', async () => {
    const { api, sent } = fake({
      'GET /appointments/a9': [one('a9', { version: 2 })],
      'PATCH /appointments/a9': [
        new TypeError('Failed to fetch'),
        fail(409, 'INVALID_TRANSITION'),
        fail(409, 'VERSION_CONFLICT', { currentVersion: 3 }),
      ],
    });
    expect(await api.setStatus('a9', 'scheduled')).toEqual({ ok: false, reason: 'NETWORK' });
    expect(await api.setStatus('a9', 'scheduled')).toEqual({ ok: false, reason: 'INVALID_TRANSITION' });
    const patches = sent.filter((s) => s.method === 'PATCH');
    expect(patches[1]!.key).toBe(patches[0]!.key);
    expect(patches.map((s) => s.body)).toEqual([{ version: 2, status: 'scheduled' }, { version: 2, status: 'scheduled' }]);
    expect(await api.setStatus('a9', 'scheduled')).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(sent.filter((s) => s.method === 'PATCH')[2]!.key).not.toBe(patches[0]!.key);
  });
});

describe('처리하지 않은 서버 오류(#73 리뷰)', () => {
  it('W2: 409 뒤 같은 예약을 다시 조회하고 최신 version으로 재시도한다', async () => {
    const booking = appt('a1');
    const response = (version: number) => appointments([{ ...booking, version }]);
    const { api, sent } = fake({
      ...defaults(),
      'GET /appointments': [response(1), response(2), response(3)],
      'GET /staff': Array.from({ length: 3 }, () => staffList([staff('s1')])),
      'GET /calendar-blocks': Array.from({ length: 3 }, () => blocksPage()),
      'GET /settings/business-hours': Array.from({ length: 3 }, () => env(200, hours)),
      'GET /closures': Array.from({ length: 3 }, noClosures),
      'PATCH /appointments/a1': [
        fail(409, 'VERSION_CONFLICT', { currentVersion: 2 }),
        saved('a1', { version: 3, status: 'completed' }),
      ],
    });
    const router = createMemoryRouter(routes, { initialEntries: ['/calendar?date=2026-12-01'] });
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CalendarApiProvider value={api}>
          <RouterProvider router={router} />
        </CalendarApiProvider>
      </SessionLoaderProvider>,
    );
    const day = await screen.findByRole('region', { name: '12월 1일' });
    await userEvent.click(await within(day).findByRole('button', { name: /합성 고객/ }));
    const panel = await screen.findByRole('dialog', { name: '합성 고객' });
    await userEvent.click(within(panel).getByRole('button', { name: '시술 완료' }));
    await userEvent.click(await screen.findByRole('button', { name: '완료만 하기' }));
    expect(await within(panel).findByText(/그사이 다른 곳에서 이 예약이 바뀌었어요/)).toBeInTheDocument();
    await waitFor(() => expect(sent.filter((request) => request.url.includes('/appointments?'))).toHaveLength(2));
    await userEvent.click(within(panel).getByRole('button', { name: '시술 완료' }));
    await userEvent.click(await screen.findByRole('button', { name: '완료만 하기' }));
    expect(sent.filter((request) => request.method === 'PATCH').map((request) => request.body)).toEqual([
      { status: 'completed', version: 1 },
      { status: 'completed', version: 2 },
    ]);
  });

  it('500과 401은 FAILED로 돌려준다 — 던지지 않는다(401의 로그인 화면 이동은 lib/http, auth.test)', async () => {
    const { api } = fake({
      'GET /appointments/a1': [one('a1')],
      'PATCH /appointments/a1': [fail(500, 'INTERNAL'), fail(401, 'UNAUTHENTICATED')],
    });
    expect(await api.setStatus('a1', 'completed')).toEqual({ ok: false, reason: 'FAILED' });
    expect(await api.setStatus('a1', 'completed')).toEqual({ ok: false, reason: 'FAILED' });
  });

  it('W2: 서버 오류면 저장 중에서 풀리고 다시 시도할 수 있다는 안내', async () => {
    const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    const api: CalendarApi = { ...base, setStatus: async () => ({ ok: false, reason: 'FAILED' }) };
    const router = createMemoryRouter(routes, { initialEntries: ['/calendar?view=week&date=2026-11-18'] });
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CalendarApiProvider value={api}>
          <RouterProvider router={router} />
        </CalendarApiProvider>
      </SessionLoaderProvider>,
    );
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
    const panel = await screen.findByRole('dialog', { name: '최유나' });
    await userEvent.click(within(panel).getByRole('button', { name: '시술 완료' }));
    await userEvent.click(await screen.findByRole('button', { name: '완료만 하기' }));
    expect(await within(panel).findByText('저장하지 못했어요. 잠시 뒤 다시 시도해 주세요.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '시술 완료' })).toBeEnabled();
  });
});

describe('예약 바꾸기(W2 바꾸기)', () => {
  it('상세 404는 null, PATCH는 version과 바뀐 칸만 — 화면 표시용 이름은 보내지 않는다', async () => {
    const { api, sent } = fake({
      'GET /appointments/none': [fail(404, 'NOT_FOUND')],
      'PATCH /appointments/a1': [saved('a1', { version: 3, startAt: '2026-12-01T06:00:00.000Z' }), fail(409, 'VERSION_CONFLICT', { currentVersion: 4 })],
    });
    expect(await api.appointment('none')).toBeNull();
    const r = await api.updateAppointment('a1', { version: 2, startAt: '2026-12-01T06:00:00.000Z', customerId: 'c2', customerName: '합성 둘', menuName: null }, { idempotencyKey: 'k-e' });
    expect(r).toMatchObject({ ok: true, value: { version: 3 } });
    expect(sent[1]).toMatchObject({ method: 'PATCH', key: 'k-e', body: { version: 2, startAt: '2026-12-01T06:00:00.000Z', customerId: 'c2' } });
    expect(Object.keys(sent[1]!.body as object).sort()).toEqual(['customerId', 'startAt', 'version']);
    expect(await api.updateAppointment('a1', { version: 2, memo: 'x' })).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
  });

  it('되돌리기 기한은 되돌리기 목록에서 찾는다(D-148 안내용) — 다음 쪽까지 보고, 목록에 없으면 null', async () => {
    const until = '2026-12-10T01:00:00.000Z';
    const { api, sent } = fake({ 'GET /appointments': [
      appointments([appt('a1', { revertibleUntil: until })], 'c2'), appointments([appt('a2', { revertibleUntil: until })]), appointments(),
    ] });
    expect(await api.revertibleUntil!('a2')).toBe(until);
    expect(await api.revertibleUntil!('a2')).toBeNull();
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/appointments?revertible=true&limit=100', '/api/appointments?revertible=true&cursor=c2&limit=100', '/api/appointments?revertible=true&limit=100',
    ]);
  });

  it('메뉴에 안 정한 시간은 null 그대로 넘긴다(06 D3). 정리 시간은 새 이름 defaultCleanupMin', async () => {
    const menu = { id: 'm1', name: '상담', defaultDurationMin: null, defaultCleanupMin: 5, defaultPrepMin: 5, defaultPrice: 0, active: true, version: 1, ...meta };
    const { api } = fake({ 'GET /menus': [env(200, { menus: [menu] })] });
    expect(await api.menus()).toEqual([{ id: 'm1', name: '상담', durationMin: null, cleanupMin: 5 }]);
  });

  it('미지정 담당자는 null, 서버 겹침 id·저장 경고를 그대로 받는다', async () => {
    const warnings = [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a2'] }];
    const { api } = fake({
      'GET /appointments/a1': [one('a1', { staffId: null, overlappingAppointmentIds: ['a2'] })],
      'PATCH /appointments/a1': [saved('a1', { version: 2, warnings })],
    });
    expect(await api.appointment('a1')).toMatchObject({ staffId: null, cleanupMin: 10, overlappingAppointmentIds: ['a2'] });
    expect(await api.updateAppointment('a1', { version: 1, staffId: 's1' })).toMatchObject({ ok: true, value: { warnings } });
  });

  it('미리 보기는 키 없이 POST, 예약 규칙은 settings/appointment-rules', async () => {
    const warnings = [{ code: 'CLOSED_DAY', relatedIds: [] }];
    const { api, sent } = fake({
      'POST /appointments/preview-warnings': [env(200, { warnings })],
      'GET /settings/appointment-rules': [env(200, { requireStaffSelection: true })],
    });
    const body = { appointmentId: 'a1', version: 2, startAt: '2026-12-01T06:00:00.000Z' };
    expect(await api.previewWarnings(body)).toEqual(warnings);
    expect(sent[0]).toMatchObject({ method: 'POST', body, key: undefined });
    expect(await api.appointmentRules()).toEqual({ requireStaffSelection: true, ledgerMoveUntil: null });
  });
});

describe('예약 등록', () => {
  it('메뉴 id·정리 시간(새 이름)을 그대로 보내고, 담당자 필수·입력 오류는 이유로 돌려준다', async () => {
    const { api, sent } = fake({
      'POST /appointments': [
        env(201, { appointment: appt('n1', { menuId: 'm1', menuName: '합성 관리' }), warnings: [] }),
        fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'staffId', code: 'REQUIRED' }] }),
        fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'menuId', code: 'NOT_FOUND' }] }),
      ],
    });
    const input = {
      customerId: 'c1', customerName: '합성 고객', customerPhone: null, menuId: 'm1', menuName: '합성 관리',
      staffId: 's1', startAt: '2026-12-01T01:00:00.000Z', durationMin: 60, cleanupMin: 10, memo: null,
    };
    expect(await api.createAppointment(input, { idempotencyKey: 'k-1' })).toMatchObject({ ok: true, value: { id: 'n1', menuId: 'm1' } });
    expect(sent[0]).toMatchObject({
      key: 'k-1',
      body: { customerId: 'c1', staffId: 's1', menuId: 'm1', startAt: input.startAt, durationMin: 60, cleanupMin: 10, memo: null },
    });
    expect(await api.createAppointment({ ...input, staffId: null })).toEqual({ ok: false, reason: 'STAFF_REQUIRED' });
    expect(await api.createAppointment(input)).toEqual({ ok: false, reason: 'INVALID_INPUT' });
    await expect(api.createAppointment({ ...input, customerId: null })).rejects.toThrow('CUSTOMER_REQUIRED');
  });

  it('실제 API 거부 문구(설계 05)', () => {
    expect(rejectText('NO_CHANGE')).toBe('이미 같은 상태예요.');
    expect(rejectText('VERSION_CONFLICT')).toBe('그사이 다른 곳에서 이 예약이 바뀌었어요. 다시 열어 확인해 주세요.');
    expect(rejectText('NETWORK')).toBe('저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.');
    expect(rejectText('STAFF_REQUIRED')).toBe('담당자를 골라 주세요.');
  });
});

describe('공통 응답(success·data·error)', () => {
  it('예약 목록 말고는 Accept로 공통 응답을 고른다', async () => {
    const menu = { id: 'm1', name: '상담', defaultDurationMin: 60, defaultCleanupMin: 0, defaultPrice: 0, active: true, version: 1, ...meta };
    const { api, sent } = fake({
      ...defaults(),
      'GET /menus': [env(200, { menus: [menu] })],
      'GET /settings/appointment-rules': [env(200, { requireStaffSelection: false })],
      'POST /appointments/preview-warnings': [env(200, { warnings: [] })],
      'GET /appointments/a9': [one('a9')],
      'PATCH /appointments/a9': [saved('a9', { version: 2 })],
      'POST /calendar-blocks': [env(201, { calendarBlock: block })],
      'DELETE /calendar-blocks/b1': [new Response(null, { status: 204 })],
    });
    await api.range('2026-12-01', '2026-12-01');
    await api.menus();
    await api.appointmentRules();
    expect(await api.previewWarnings({ startAt: '2026-12-01T06:00:00.000Z' } as never)).toEqual([]);
    expect(await api.setStatus('a9', 'completed')).toMatchObject({ ok: true, value: { version: 2 } });
    expect(await api.createBlock({ startAt: block.startAt, endAt: block.endAt, allStaff: true, staffIds: [], memo: null })).toMatchObject({ id: 'b1' });
    expect(await api.removeBlock('b1', 1)).toEqual({ ok: true, value: null });
    const accept = (s: Sent) => `${s.method} ${s.url.split('?')[0]} ${s.accept.startsWith(ENVELOPE) ? 'envelope' : s.accept}`;
    expect(sent.map(accept).sort()).toEqual([
      'DELETE /api/calendar-blocks/b1 envelope',
      'GET /api/appointments application/json',
      'GET /api/appointments/a9 envelope',
      'GET /api/calendar-blocks envelope',
      'GET /api/closures envelope',
      'GET /api/menus envelope',
      'GET /api/settings/appointment-rules envelope',
      'GET /api/settings/business-hours envelope',
      'GET /api/staff envelope',
      'PATCH /api/appointments/a9 envelope',
      'POST /api/appointments/preview-warnings envelope',
      'POST /api/calendar-blocks envelope',
    ]);
  });

  it('data 모양이 다르면 결과 모름(NETWORK) — 같은 상태 요청은 같은 키로 다시 보낸다', async () => {
    const { api, sent } = fake({
      'GET /appointments/a1': [one('a1')],
      'PATCH /appointments/a1': [env(200, { warnings: [] }), saved('a1', { version: 2, status: 'completed' })],
      'GET /calendar-blocks': [env(200, { items: [block], nextCursor: null })],
    });
    expect(await api.setStatus('a1', 'completed')).toEqual({ ok: false, reason: 'NETWORK' });
    expect(await api.setStatus('a1', 'completed')).toMatchObject({ ok: true, value: { version: 2 } });
    const patches = sent.filter((s) => s.method === 'PATCH');
    expect(patches[1]!.key).toBe(patches[0]!.key);
    await expect(api.reads!.blocks('2026-12-01', '2026-12-01')).rejects.toBeInstanceOf(NetworkError);
  });
});

function renderCalendar(api: CalendarApi, view = 'week') {
  const router = createMemoryRouter(routes, { initialEntries: [`/calendar?view=${view}&date=2026-12-01`] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CalendarApiProvider value={api}><RouterProvider router={router} /></CalendarApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

describe('캘린더 화면의 독립 조회', () => {
  it.each([
    ['appointments', '예약'], ['staff', '담당자'], ['calendar-blocks', '관리 불가 시간'],
    ['settings/business-hours', '영업시간'], ['closures', '휴무'],
  ])('%s 503에서 다른 데이터는 유지하고 필요한 조회만 재시도한다', async (resource, label) => {
    const replies = defaults();
    if (resource === 'staff') {
      replies['GET /appointments'] = [appointments([appt('a1'), appt('a2', { staffId: 's2', customerName: '두 번째 고객' })])];
      replies['GET /staff'] = [staffList([staff('s1'), staff('s2')])];
    }
    if (resource === 'calendar-blocks') replies['GET /appointments'].push(appointments([appt('a1', { blockedBy: ['b1'] })]));
    const route = `GET /${resource}` as keyof typeof replies;
    replies[route].unshift(fail(503, 'UNAVAILABLE'));
    const { api, sent } = fake(replies);
    renderCalendar(api);

    const error = (await screen.findByText(`${label} 조회를 완료하지 못했어요.`)).closest('[role="status"]')!;
    if (resource !== 'appointments') expect(await screen.findByRole('button', { name: /합성 고객/ })).toBeInTheDocument();
    if (resource !== 'calendar-blocks') expect(await screen.findByRole('button', { name: /합성 차단/ })).toBeInTheDocument();
    if (resource === 'staff') {
      const [first, second] = await Promise.all([screen.findByRole('button', { name: /합성 고객/ }), screen.findByRole('button', { name: /두 번째 고객/ })]);
      // 위치는 카드를 감싸는 칸이 가진다(#171).
      expect(first.parentElement!.style.left).not.toBe(second.parentElement!.style.left);
    }
    expect(document.querySelector('[data-kind="empty"]')).toBeNull();
    await userEvent.click(within(error as HTMLElement).getByRole('button', { name: '다시 불러오기' }));
    await waitFor(() => expect(screen.queryByText(`${label} 조회를 완료하지 못했어요.`)).not.toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('[data-kind="empty"]')).not.toBeNull());
    if (resource === 'calendar-blocks') expect(await screen.findByRole('button', { name: /합성 고객.*겹침/ })).toHaveAttribute('data-overlap', 'true');
    expect(sent).toHaveLength(resource === 'calendar-blocks' ? 7 : 6);
    expect(sent.filter(({ url }) => url.split('?')[0]?.endsWith(`/${resource}`))).toHaveLength(2);
  });

  it('차단 재조회는 성공하고 함께 다시 읽은 예약만 실패하면 이전 겹침 판정을 쓰지 않고 미확인으로 알린다', async () => {
    const replies = defaults();
    // 처음: 예약은 b1과 겹친다는 판정, 차단 조회는 503. 다시 불러오기: 차단은 b1이 지워진 결과, 예약은 503. 마지막: 예약 판정 갱신.
    replies['GET /appointments'] = [appointments([appt('a1', { blockedBy: ['b1'] })]), fail(503, 'UNAVAILABLE'), appointments([appt('a1')])];
    replies['GET /calendar-blocks'] = [fail(503, 'UNAVAILABLE'), blocksPage()];
    const { api } = fake(replies);
    renderCalendar(api);

    expect(await screen.findByRole('button', { name: /합성 고객.*겹침/ })).toHaveAttribute('data-overlap', 'true');
    const blocksError = (await screen.findByText('관리 불가 시간 조회를 완료하지 못했어요.')).closest('[role="status"]')!;
    await userEvent.click(within(blocksError as HTMLElement).getByRole('button', { name: '다시 불러오기' }));

    const stale = (await screen.findByText(/예약 조회를 완료하지 못했어요\. 겹침 표시는 다시 불러온 뒤 보여요\./)).closest('[role="status"]')!;
    expect(screen.queryByText('관리 불가 시간 조회를 완료하지 못했어요.')).not.toBeInTheDocument();
    const card = screen.getByRole('button', { name: /합성 고객/ });
    expect(card).not.toHaveAttribute('data-overlap');
    expect(within(card).queryByText('겹침')).not.toBeInTheDocument();

    await userEvent.click(within(stale as HTMLElement).getByRole('button', { name: '다시 불러오기' }));
    await waitFor(() => expect(screen.queryByText(/겹침 표시는 다시 불러온 뒤 보여요/)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /합성 고객/ })).not.toHaveAttribute('data-overlap');
  });

  it('모바일 월간에서 예약 조회가 실패해도 선택한 날의 관리 불가 시간을 표시한다', async () => {
    setTestWidth(375);
    const { api } = fake({ ...defaults(), 'GET /appointments': [fail(503, 'UNAVAILABLE')] });
    renderCalendar(api, 'month');
    expect(await screen.findByText('예약 조회를 완료하지 못했어요.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /관리 불가.*합성 차단/ })).toBeInTheDocument();
    expect(screen.queryByText('예약이 없어요')).not.toBeInTheDocument();
  });

  it('모바일에서 지연된 예약은 빈 결과와 구분하고, 전 주의 늦은 응답은 버린다', async () => {
    setTestWidth(375);
    let resolvePrior!: (reply: Response) => void;
    const delayed = new Promise<Response>((resolve) => { resolvePrior = resolve; });
    const replies = defaults();
    const { api } = fake({ ...replies, 'GET /appointments': [() => delayed, appointments()] });
    const router = renderCalendar(api, 'month');
    expect(await screen.findByText('예약 불러오는 중…')).toBeInTheDocument();
    expect(screen.queryByText('예약이 없어요')).not.toBeInTheDocument();
    await act(() => router.navigate('/calendar?view=month&date=2027-02-01'));
    expect(await screen.findByText('예약이 없어요')).toBeInTheDocument();
    await act(async () => { resolvePrior(appointments([appt('a1')])); await delayed; });
    expect(screen.queryByText('합성 고객')).not.toBeInTheDocument();
    expect(screen.getByText('예약이 없어요')).toBeInTheDocument();
  });
});

describe('주 이동 — 이미 본 주 먼저 보이기(체감 로딩 12/21)', () => {
  it('돌아온 주는 기억한 예약을 바로 보이며 "불러오는 중"을 함께 두고, 새로 읽기가 실패하면 그 값 + 실패 안내', async () => {
    let resolveBack!: (reply: Response) => void;
    const back = new Promise<Response>((resolve) => { resolveBack = resolve; });
    const thrice = (make: () => Response) => [make(), make(), make()];
    const { api } = fake({
      'GET /appointments': [appointments([appt('a1')]), appointments(), () => back],
      'GET /staff': thrice(() => staffList([staff('s1')])),
      'GET /calendar-blocks': thrice(() => blocksPage()),
      'GET /settings/business-hours': thrice(() => env(200, hours)),
      'GET /closures': thrice(noClosures),
    });
    const router = renderCalendar(api);
    expect(await screen.findByText('합성 고객')).toBeInTheDocument();
    await act(() => router.navigate('/calendar?view=week&date=2026-12-08'));
    await waitFor(() => expect(screen.queryByText('합성 고객')).not.toBeInTheDocument());

    await act(() => router.navigate('/calendar?view=week&date=2026-12-01'));
    expect(screen.getByText('합성 고객')).toBeInTheDocument(); // 기다리지 않고 바로
    expect(screen.getByText('예약 불러오는 중…')).toBeInTheDocument();
    await act(async () => { resolveBack(fail(503, 'UNAVAILABLE')); await back; });
    expect(await screen.findByText(/예약 조회를 완료하지 못했어요/)).toBeInTheDocument();
    expect(screen.getByText('합성 고객')).toBeInTheDocument();
  });
});
