// BEA-179 ② W4 실제 연결: 차단 넣기·고치기·지우기 창구, blockedBy 겹침 표시, 지우기 확인 시트, W3 관리 불가 경고. 합성 데이터만.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CalendarApiProvider, createMemoryCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { createHttpCalendarApi } from '@/features/calendar/httpApi';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { blockChangeOf, blockDraftPeriod, blockEditStart, blockEndChoices } from '@/pages/calendar/BlockPanel';
import { blockRejectText } from '@/pages/calendar/EntrySheet';
import { HttpError } from '@/lib/http';
import { seedCalendar } from '@/features/calendar/mockData';
import { overlapsBlock, overlappingBlocks, type CalendarAppointment } from '@/features/calendar/model';
import { createHttp, type Fetcher } from '@/lib/http';
import { routes } from '@/routes';

type Sent = { url: string; method: string; key: string | undefined; accept: string; body: unknown };
function fake(...replies: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url, method: init.method ?? 'GET', key: headers['Idempotency-Key'], accept: headers.Accept!, body: init.body ? JSON.parse(init.body as string) : undefined });
    const next = replies.shift()!;
    if (!(next instanceof Response)) throw next;
    return next;
  };
  return { api: createHttpCalendarApi(createHttp(fetcher)), sent };
}
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const env = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': ENVELOPE } });
const rejected = (status: number, code: string, details: unknown = {}) => env(status, { success: false, data: null, error: { code, message: 'x', details } });
const meta = { createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };
const blockRow = { id: 'b9', startAt: '2026-12-01T03:00:00.000Z', endAt: '2026-12-01T04:00:00.000Z', allStaff: true, staffIds: [], memo: '점심', version: 1, ...meta };

describe('창구: 차단 넣기·지우기', () => {
  it('넣기는 POST(전체면 빈 staffIds)·키, 지우기는 DELETE ?version·키, 404·409·연결 실패는 이유로', async () => {
    const { api, sent } = fake(
      env(201, { success: true, data: { calendarBlock: blockRow }, error: null }),
      new Response(null, { status: 204 }),
      rejected(404, 'NOT_FOUND'),
      rejected(409, 'VERSION_CONFLICT', { currentVersion: 2 }),
      new TypeError('Failed to fetch'),
    );
    const made = await api.createBlock(
      { startAt: blockRow.startAt, endAt: blockRow.endAt, allStaff: true, staffIds: ['s1'], memo: '점심' },
      { idempotencyKey: 'k-b' },
    );
    expect(made).toEqual({ id: 'b9', startAt: blockRow.startAt, endAt: blockRow.endAt, allStaff: true, staffIds: [], memo: '점심', version: 1 });
    expect(sent[0]).toMatchObject({ method: 'POST', url: '/api/calendar-blocks', key: 'k-b', body: { allStaff: true, staffIds: [] } });
    expect(sent[0]!.accept.startsWith(ENVELOPE)).toBe(true);
    expect(await api.removeBlock('b9', 1, { idempotencyKey: 'k-d' })).toEqual({ ok: true, value: null });
    expect(sent[1]).toMatchObject({ method: 'DELETE', url: '/api/calendar-blocks/b9?version=1', key: 'k-d' });
    expect(sent[1]!.accept.startsWith(ENVELOPE)).toBe(true);
    expect(await api.removeBlock('b9', 1)).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
    expect(await api.removeBlock('b9', 1)).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(await api.removeBlock('b9', 1)).toMatchObject({ ok: false, reason: 'NETWORK' });
  });
});

describe('W4 넣기 거절 문구(#86 리뷰)', () => {
  it('담당자 칸 422는 고르기 안내, 시각 칸은 시각 안내, 그 밖 422는 입력 확인, 서버 오류는 다시 시도', () => {
    const v = (field: string) => new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field, code: 'INACTIVE' }] });
    expect(blockRejectText(v('staffIds'))).toBe('담당자를 다시 골라 주세요. 숨긴 담당자는 고를 수 없어요.');
    expect(blockRejectText(v('endAt'))).toBe('시작과 끝 시각을 확인해 주세요.');
    expect(blockRejectText(v('memo'))).toBe('입력값을 확인해 주세요.');
    expect(blockRejectText(new HttpError(500, 'UNKNOWN'))).toBe('저장하지 못했어요. 잠시 뒤 다시 해 주세요.');
  });
});

describe('겹침 표시는 서버 blockedBy를 쓴다(설계 09 D5)', () => {
  const a = { id: 'a1', customerName: '합성', menuName: null, staffId: 's1', startAt: '2026-12-01T01:00:00Z', durationMin: 60, cleanupMin: 0, memo: null, status: 'scheduled' } as CalendarAppointment;
  const far = { id: 'b-far', startAt: '2026-12-02T01:00:00Z', endAt: '2026-12-02T02:00:00Z', allStaff: true, staffIds: [], memo: null };
  it('blockedBy에 id가 있으면 겹침 — 조회 창 밖이라 blocks에 없어도', () => {
    expect(overlapsBlock({ ...a, blockedBy: ['b-outside'] }, [])).toBe(true);
    expect(overlapsBlock({ ...a, blockedBy: [] }, [{ ...far, startAt: a.startAt, endAt: '2026-12-01T03:00:00Z' }])).toBe(false);
    expect(overlappingBlocks({ ...a, blockedBy: ['b-far'] }, [far])).toEqual([far]);
  });
});

function renderAt(api: CalendarApi) {
  const router = createMemoryRouter(routes, { initialEntries: ['/calendar?view=week&date=2026-11-18'] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CalendarApiProvider value={api}>
        <CustomerApiProvider value={createMemoryCustomerApi()}>
          <RouterProvider router={router} />
        </CustomerApiProvider>
      </CalendarApiProvider>
    </SessionLoaderProvider>,
  );
}
const lunch = async () => within(await screen.findByRole('region', { name: '11월 19일' })).getByRole('button', { name: /관리 불가 시간 11\/19\(목\) 12:00–13:00 · 점심/ });

describe('W4 관리 불가 시간 보기·지우기', () => {
  it('칸을 누르면 시간·대상·메모, 지우기 → 확인 시트 → 지우면 캘린더에서 사라진다', async () => {
    renderAt(createMemoryCalendarApi(seedCalendar('2026-11-18')));
    await userEvent.click(await lunch());
    const panel = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    expect(panel).toHaveTextContent('11/19(목) 12:00–13:00');
    expect(panel).toHaveTextContent('모든 담당자');
    await userEvent.click(within(panel).getByRole('button', { name: '지우기' }));
    const ask = await screen.findByRole('alertdialog', { name: /관리 불가 시간을 지울까요/ });
    await userEvent.click(within(ask).getByRole('button', { name: '지우기' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '관리 불가 시간' })).not.toBeInTheDocument());
    expect(within(await screen.findByRole('region', { name: '11월 19일' })).queryByText('관리 불가')).not.toBeInTheDocument();
  });

  it('응답을 못 받으면 다시 지우기는 같은 키, 그사이 바뀌었으면 안내', async () => {
    const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    const keys: (string | undefined)[] = [];
    const replies = ['NETWORK', 'VERSION_CONFLICT'] as const;
    let i = 0;
    const api: CalendarApi = {
      ...base,
      removeBlock: async (_id, _v, options) => {
        keys.push(options?.idempotencyKey);
        return { ok: false, reason: replies[i++]! };
      },
    };
    renderAt(api);
    await userEvent.click(await lunch());
    const panel = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    const removeOnce = async () => {
      await userEvent.click(within(panel).getByRole('button', { name: '지우기' }));
      await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '지우기' }));
    };
    await removeOnce();
    expect(await within(panel).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await removeOnce();
    expect(keys[1]).toBe(keys[0]);
    expect(await within(await screen.findByRole('dialog', { name: '관리 불가 시간' })).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서');
  });
});

describe('패널은 하나씩, 월 보기에서도 연다(#86 리뷰)', () => {
  it('웹 월 보기의 관리 불가 줄을 눌러도 보기·지우기가 열린다', async () => {
    const router = createMemoryRouter(routes, { initialEntries: ['/calendar?view=month&date=2026-11-18'] });
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CalendarApiProvider value={createMemoryCalendarApi(seedCalendar('2026-11-18'))}>
          <RouterProvider router={router} />
        </CalendarApiProvider>
      </SessionLoaderProvider>,
    );
    const day = await screen.findByRole('region', { name: '11월 19일' });
    await userEvent.click(within(day).getByRole('button', { name: /관리 불가 · 점심/ }));
    expect(await screen.findByRole('dialog', { name: '관리 불가 시간' })).toHaveTextContent('11/19(목) 12:00–13:00');
  });

  it('관리 불가 패널을 연 채 예약 칸이나 + 예약을 누르면 관리 불가 패널은 닫힌다', async () => {
    renderAt(createMemoryCalendarApi(seedCalendar('2026-11-18')));
    await userEvent.click(await lunch());
    await screen.findByRole('dialog', { name: '관리 불가 시간' });
    const tuesday = await screen.findByRole('region', { name: '11월 17일' });
    await userEvent.click(within(tuesday).getByRole('button', { name: /최유나/ }));
    expect(await screen.findByRole('dialog', { name: '최유나' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '관리 불가 시간' })).not.toBeInTheDocument());

    await userEvent.click(await lunch());
    await screen.findByRole('dialog', { name: '관리 불가 시간' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    expect(await screen.findByRole('dialog', { name: '예약 넣기' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '관리 불가 시간' })).not.toBeInTheDocument());
  });
});

describe('W3: 관리 불가와 겹치면 저장 전 빨간 안내, 그대로 저장(rev.3.1)', () => {
  it('화면이 모르는 차단(다른 곳에서 방금 생김)이면 일반 관리 불가 문구', async () => {
    const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    const api: CalendarApi = { ...base, previewWarnings: async () => [{ code: 'OVERLAP_BLOCK', relatedIds: ['b-new'] }] };
    renderAt(api);
    await screen.findByRole('region', { name: '11월 16일' });
    await userEvent.click(screen.getByRole('button', { name: '예약' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    await userEvent.type(within(sheet).getByPlaceholderText('이름 두 글자'), '이서윤');
    await userEvent.click(await within(sheet).findByRole('button', { name: /^이서윤/ }));
    await userEvent.click(sheet.querySelector<HTMLElement>('#entry-time')!);
    await userEvent.click(await screen.findByRole('option', { name: '19:00' }));
    expect(await within(sheet).findByText('관리 불가 시간과 겹쳐요.')).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: '저장' })).toBeEnabled();
  });
});

describe('창구: 차단 고치기(#42 PATCH)', () => {
  it('PATCH에 version·바뀐 칸·키, 봉투로 읽고, 409·422·404·연결 실패는 이유로, version이 없으면 보내지 않는다', async () => {
    const { api, sent } = fake(
      env(200, { success: true, data: { calendarBlock: { ...blockRow, endAt: '2026-12-01T05:00:00.000Z', memo: null, version: 2 } }, error: null }),
      rejected(409, 'VERSION_CONFLICT', { currentVersion: 3 }),
      rejected(422, 'VALIDATION_FAILED', { fields: [{ field: 'endAt', code: 'INVALID_PERIOD' }] }),
      rejected(404, 'NOT_FOUND'),
      new TypeError('Failed to fetch'),
    );
    const r = await api.updateBlock('b9', { version: 1, endAt: '2026-12-01T05:00:00.000Z', memo: null }, { idempotencyKey: 'k-u' });
    expect(r).toEqual({ ok: true, value: { id: 'b9', startAt: blockRow.startAt, endAt: '2026-12-01T05:00:00.000Z', allStaff: true, staffIds: [], memo: null, version: 2 } });
    expect(sent[0]).toMatchObject({ method: 'PATCH', url: '/api/calendar-blocks/b9', key: 'k-u', body: { version: 1, endAt: '2026-12-01T05:00:00.000Z', memo: null } });
    expect(Object.keys(sent[0]!.body as object).sort()).toEqual(['endAt', 'memo', 'version']);
    expect(sent[0]!.accept.startsWith(ENVELOPE)).toBe(true);
    expect(await api.updateBlock('b9', { version: 1, memo: 'x' })).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(await api.updateBlock('b9', { version: 1, endAt: blockRow.startAt })).toMatchObject({ ok: false, reason: 'INVALID_INPUT' });
    expect(await api.updateBlock('b9', { version: 1, memo: 'x' })).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
    expect(await api.updateBlock('b9', { version: 1, memo: 'x' })).toMatchObject({ ok: false, reason: 'NETWORK' });
    expect(await api.updateBlock('b9', { version: undefined, memo: 'x' })).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(sent).toHaveLength(5);
  });

  it('가짜 저장소: version이 다르면 409, 끝이 시작보다 빠르면 거부, 고치면 version이 오른다', async () => {
    const api = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    const b1 = (await api.range('2026-11-19', '2026-11-19')).blocks.find((b) => b.memo === '점심')!;
    expect(await api.updateBlock(b1.id, { version: 2, memo: 'x' })).toMatchObject({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(await api.updateBlock(b1.id, { version: 1, endAt: b1.startAt })).toMatchObject({ ok: false, reason: 'INVALID_INPUT' });
    expect(await api.updateBlock('none', { version: 1, memo: 'x' })).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
    const r = await api.updateBlock(b1.id, { version: 1, memo: '병원' });
    expect(r).toMatchObject({ ok: true, value: { id: b1.id, memo: '병원', version: 2, startAt: b1.startAt } });
  });
});

describe('바꾸기 칸 계산', () => {
  it('하루 안이면 날짜·시작·끝(자정 끝은 24:00), 날을 넘으면 메모만', () => {
    // 매장 시간(서울) 12/01 22:00–24:00, 12/01 22:00–12/02 01:00
    expect(blockEditStart({ startAt: '2026-12-01T13:00:00Z', endAt: '2026-12-01T15:00:00Z' })).toEqual({ date: '2026-12-01', from: '22:00', to: '24:00', oneDay: true });
    expect(blockEditStart({ startAt: '2026-12-01T13:00:00Z', endAt: '2026-12-01T16:00:00Z' })).toMatchObject({ oneDay: false });
  });
  it('끝 목록은 시작보다 늦은 15분 단위 ~ 24:00', () => {
    expect(blockEndChoices('23:15')).toEqual(['23:30', '23:45', '24:00']);
    expect(blockEndChoices('10:07')[0]).toBe('10:15');
  });
  it('날짜·시각을 그대로 두면 초가 있는 원래 시각을 그대로 써서 메모만 고치면 메모만 보낸다(#270 리뷰)', () => {
    const b = { startAt: '2026-12-01T03:00:30.250Z', endAt: '2026-12-01T04:00:45.000Z', memo: '점심', version: 2 };
    const same = blockDraftPeriod(b, '2026-12-01', { from: '12:00', to: '13:00' });
    expect(same).toEqual({ startAt: b.startAt, endAt: b.endAt });
    expect(blockChangeOf(b, { ...same, memo: '병원' })).toEqual({ version: 2, memo: '병원' });
    // 끝만 바꾸면 시작은 원래 값 그대로, 끝만 새 값
    expect(blockDraftPeriod(b, '2026-12-01', { from: '12:00', to: '14:00' })).toEqual({ startAt: b.startAt, endAt: '2026-12-01T05:00:00.000Z' });
    // 날짜를 바꾸면 둘 다 새 값
    expect(blockDraftPeriod(b, '2026-12-02', { from: '12:00', to: '13:00' })).toEqual({ startAt: '2026-12-02T03:00:00.000Z', endAt: '2026-12-02T04:00:00.000Z' });
  });
  it('바뀐 칸만 담고, 안 바뀌었으면 null(메모 공백은 없음과 같다)', () => {
    const b = { startAt: blockRow.startAt, endAt: blockRow.endAt, memo: '점심', version: 4 };
    expect(blockChangeOf(b, { startAt: '2026-12-01T03:00:00Z', endAt: blockRow.endAt, memo: ' 점심 ' })).toBeNull();
    expect(blockChangeOf(b, { startAt: blockRow.startAt, endAt: '2026-12-01T05:00:00.000Z', memo: '  ' })).toEqual({ version: 4, endAt: '2026-12-01T05:00:00.000Z', memo: null });
  });
});

describe('W4 관리 불가 시간 바꾸기', () => {
  it('바꾸기 → 끝·메모를 고쳐 저장하면 패널과 캘린더에 새 시간이 보인다', async () => {
    renderAt(createMemoryCalendarApi(seedCalendar('2026-11-18')));
    await userEvent.click(await lunch());
    const panel = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
    expect(panel.querySelector('#block-edit-from')).toHaveTextContent('12:00');
    const to = panel.querySelector<HTMLElement>('#block-edit-to')!;
    await userEvent.click(to);
    const list = await waitFor(() => document.getElementById(to.getAttribute('aria-controls')!)!);
    await userEvent.click(await within(list).findByRole('option', { name: '14:00' }));
    const memo = within(panel).getByRole('textbox');
    await userEvent.clear(memo);
    await userEvent.type(memo, '병원');
    await userEvent.click(within(panel).getByRole('button', { name: '저장' }));
    const after = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    await waitFor(() => expect(after).toHaveTextContent('11/19(목) 12:00–14:00'));
    expect(after).toHaveTextContent('병원');
    expect(within(await screen.findByRole('region', { name: '11월 19일' })).getByRole('button', { name: /관리 불가 시간 11\/19\(목\) 12:00–14:00 · 병원/ })).toBeInTheDocument();
  });

  it('응답을 못 받으면 같은 키로 다시, 그사이 바뀌었으면 안내하고 다시 불러온다, 그만두기는 보기로', async () => {
    const base = createMemoryCalendarApi(seedCalendar('2026-11-18'));
    const keys: (string | undefined)[] = [];
    const replies = ['NETWORK', 'VERSION_CONFLICT'] as const;
    let i = 0;
    const api: CalendarApi = {
      ...base,
      updateBlock: async (_id, _c, options) => {
        keys.push(options?.idempotencyKey);
        return { ok: false, reason: replies[i++]! };
      },
    };
    renderAt(api);
    await userEvent.click(await lunch());
    const panel = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
    await userEvent.type(within(panel).getByRole('textbox'), '!');
    await userEvent.click(within(panel).getByRole('button', { name: '저장' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await userEvent.click(within(panel).getByRole('button', { name: '저장' }));
    expect(keys[1]).toBe(keys[0]);
    expect(await within(panel).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서');
    await userEvent.click(within(panel).getByRole('button', { name: '그만두기' }));
    expect(within(panel).getByRole('button', { name: '지우기' })).toBeInTheDocument();
  });

  it('그사이 다른 곳에서 바뀌어 409면 칸을 새 값으로 다시 채운다 — 다시 저장해도 다른 곳의 변경을 덮어쓰지 않는다 (#270 리뷰)', async () => {
    const seed = seedCalendar('2026-11-18');
    seed.blocks = seed.blocks.map((x) => ({ ...x, version: 1 }));
    const base = createMemoryCalendarApi(seed);
    let other = true;
    const api: CalendarApi = {
      ...base,
      updateBlock: async (id, change, options) => {
        if (other) {
          other = false;
          await base.updateBlock(id, { version: change.version, memo: '병원' });
        }
        return base.updateBlock(id, change, options);
      },
    };
    renderAt(api);
    await userEvent.click(await lunch());
    const panel = await screen.findByRole('dialog', { name: '관리 불가 시간' });
    await userEvent.click(within(panel).getByRole('button', { name: '바꾸기' }));
    await userEvent.type(within(panel).getByRole('textbox'), '!');
    await userEvent.click(within(panel).getByRole('button', { name: '저장' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('그사이 다른 곳에서');
    await waitFor(() => expect(within(panel).getByRole('textbox')).toHaveValue('병원'));
  });
});
