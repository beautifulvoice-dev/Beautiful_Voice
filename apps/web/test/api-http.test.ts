// 설계 05 확인 기준: 매장 경로, 쿼리, 키 헤더, 수정 version, 정상 JSON·빈 204, 알려진·모르는 오류, 연결 실패. 합성 데이터만.
import { describe, expect, it } from 'vitest';
import { CustomerConflictError, CustomerPhoneInUseError, CustomerValidationError } from '@/features/customers/api';
import { createHttpCustomerApi } from '@/features/customers/httpApi';
import { FieldsInvalidError, SettingsInvalidError, SettingsNotFoundError, VersionConflictError } from '@/features/settings/api';
import { createHttpSettingsApi } from '@/features/settings/httpApi';
import { SmsTemplateConflictError, SmsTemplateInvalidError } from '@/features/smsTemplates/api';
import { createHttpSmsTemplateApi } from '@/features/smsTemplates/httpApi';
import { createHttp, HttpError, NetworkError, sessionPath, type Fetcher } from '@/lib/http';
import { createRetryKey } from '@/lib/retryKey';

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** 보낸 요청을 기록하고, 차례로 준비한 응답을 돌려주는 가짜 fetch. */
function fakeFetch(...replies: (Response | Error)[]): { fetcher: Fetcher; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher: Fetcher = async (url, init) => {
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const next = replies.shift();
    if (!next) throw new Error('준비한 응답이 없다');
    if (!(next instanceof Response)) throw next;
    return next;
  };
  return { fetcher, sent };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fail = (status: number, code: string, details: unknown = {}) => json(status, { code, message: '서버 문구', details });

describe('공통 요청부', () => {
  it('세션 경로는 칸마다 인코딩하고, 빈 쿼리는 빼고, 쓰기에는 키·JSON 헤더를 붙인다', async () => {
    const { fetcher, sent } = fakeFetch(json(200, { ok: 1 }), new Response(null, { status: 204 }));
    const h = createHttp(fetcher);
    expect(sessionPath('actions', 'a/b', 'resolve')).toBe('/api/actions/a%2Fb/resolve');
    expect(await h.get('/x', { query: { q: '김 하늘', cursor: null, limit: 20, empty: '' } })).toEqual({ ok: 1 });
    expect(sent[0]!.url).toBe('/x?q=%EA%B9%80+%ED%95%98%EB%8A%98&limit=20');
    expect(sent[0]!.headers).toEqual({ Accept: 'application/json' });
    expect(await h.send('DELETE', '/y', { idempotencyKey: 'k1', body: { a: 1 } })).toBeUndefined();
    expect(sent[1]!.headers).toMatchObject({ 'Idempotency-Key': 'k1', 'Content-Type': 'application/json' });
  });

  it('공통 표현을 요청하고 새 응답과 이전 JSON을 같은 값으로 읽는다', async () => {
    const media = 'application/vnd.beautifulvoice.envelope+json';
    const data = { appointment: { id: 'a' } };
    const wrap = (status: number, body: unknown) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': `${media}; charset=utf-8` },
    });
    const error = { code: 'VERSION_CONFLICT', message: '다시 확인해 주세요.', details: { currentVersion: 2 } };
    const { fetcher, sent } = fakeFetch(wrap(200, { success: true, data, error: null }), json(200, data.appointment),
      wrap(409, { success: false, data: null, error }));
    const h = createHttp(fetcher);
    const options = { envelope: (value: unknown) => (value as typeof data).appointment };
    expect(await h.get('/a', options)).toEqual(data.appointment);
    expect(await h.get('/a', options)).toEqual(data.appointment);
    expect(sent[0]!.headers.Accept).toBe(`${media}, application/json;q=0.9`);
    await expect(h.get('/a', options)).rejects.toMatchObject({ status: 409, code: error.code, details: error.details });
  });

  it('오류 본문의 code·details를 읽고, 못 읽으면 UNKNOWN, 연결 실패는 NetworkError, 취소는 그대로', async () => {
    const { fetcher } = fakeFetch(
      fail(409, 'STAFF_OVERLAP', { conflictingIds: ['a1'] }),
      new Response('<html>', { status: 502 }),
      new TypeError('Failed to fetch'),
      new DOMException('aborted', 'AbortError'),
    );
    const h = createHttp(fetcher);
    const known = await h.get('/a').catch((e: unknown) => e);
    expect(known).toBeInstanceOf(HttpError);
    expect(known).toMatchObject({ status: 409, code: 'STAFF_OVERLAP', details: { conflictingIds: ['a1'] } });
    expect(await h.get('/b').catch((e: unknown) => e)).toMatchObject({ status: 502, code: 'UNKNOWN', details: {} });
    expect(await h.get('/c').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await h.get('/d').catch((e: unknown) => (e as Error).name)).toBe('AbortError');
  });
});

describe('성공 응답 본문 유실', () => {
  it('201 헤더 뒤 본문 수신이 끊기면 NetworkError — 같은 키로 다시 보내게 한다', async () => {
    const broken = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"id":"c-'));
        c.error(new TypeError('network error'));
      },
    });
    const { fetcher } = fakeFetch(new Response(broken, { status: 201 }));
    const err = await createHttp(fetcher).send('POST', '/x', { body: {}, idempotencyKey: 'k' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
  });
});

describe('저장 키', () => {
  it('같은 요청은 같은 키, 내용이 바뀌거나 결과가 확정되면 새 키', () => {
    let n = 0;
    const k = createRetryKey(() => `key-${++n}`);
    expect(k.keyFor('A')).toBe('key-1');
    expect(k.keyFor('A')).toBe('key-1');
    expect(k.keyFor('B')).toBe('key-2');
    k.settle();
    expect(k.keyFor('B')).toBe('key-3');
  });
});

describe('설정 실제 어댑터', () => {
  it('영업시간은 {businessHours}로 주고받고, 숨긴 것까지는 includeInactive=true', async () => {
    const hours = { '1': [{ open: '10:00', close: '20:00' }] };
    const { fetcher, sent } = fakeFetch(json(200, { businessHours: hours }), json(200, { businessHours: null }), json(200, { items: [] }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.getBusinessHours()).toEqual(hours);
    expect(await api.putBusinessHours(null, { idempotencyKey: 'k' })).toBeNull();
    expect(sent[1]).toMatchObject({ method: 'PUT', url: '/api/settings/business-hours', body: { businessHours: null } });
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k');
    await api.listStaff({ includeInactive: true });
    expect(sent[2]!.url).toBe('/api/staff?includeInactive=true');
  });

  it('서버 거절을 화면이 아는 오류로 옮긴다', async () => {
    const { fetcher } = fakeFetch(
      fail(422, 'SETTINGS_INVALID', { reason: 'OPEN_NOT_BEFORE_CLOSE', at: '3[0]' }),
      fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'name', code: 'REQUIRED' }] }),
      fail(409, 'VERSION_CONFLICT', { currentVersion: 4 }),
      fail(404, 'NOT_FOUND'),
    );
    const api = createHttpSettingsApi(createHttp(fetcher));
    const e1 = await api.putBusinessHours({}).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(SettingsInvalidError);
    expect((e1 as SettingsInvalidError).error).toEqual({ code: 'OPEN_NOT_BEFORE_CLOSE', at: '3[0]' });
    expect(await api.addMenu({ name: '' }).catch((e: unknown) => e)).toBeInstanceOf(FieldsInvalidError);
    const e3 = await api.updateStaff('st-1', { version: 3, name: 'x' }).catch((e: unknown) => e);
    expect((e3 as VersionConflictError).currentVersion).toBe(4);
    expect(await api.removeClosure('c-1').catch((e: unknown) => e)).toBeInstanceOf(SettingsNotFoundError);
  });
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c-1', name: '합성 고객', phone: '01000000001', memo: null, birthdate: null, address: null,
  version: 2, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', active: true, deactivatedAt: null, ...over,
});

describe('고객 실제 어댑터', () => {
  it('목록은 첫 쪽만 읽고 끝까지 따라가지 않는다', async () => {
    const { fetcher, sent } = fakeFetch(json(200, { items: [row()], nextCursor: 'n1' }));
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect((await api.list(' 합성 ')).map((c) => c.id)).toEqual(['c-1']);
    expect(sent.map((s) => s.url)).toEqual(['/api/customers?q=%ED%95%A9%EC%84%B1&limit=100']);
  });

  it('목록 줄의 지갑 요약을 그대로 읽고, 요약이 없는 옛 응답이면 0·없음으로 읽는다', async () => {
    const { fetcher } = fakeFetch(json(200, {
      items: [row({ prepaidBalance: -3000, primaryPass: { name: '합성 10회권', remainingSessions: 4 } }), row({ id: 'c-2' })], nextCursor: null,
    }));
    const page = await createHttpCustomerApi(createHttp(fetcher)).listPage('');
    expect(page.items.map((c) => [c.id, c.prepaidBalance, c.primaryPass])).toEqual([
      ['c-1', -3000, { name: '합성 10회권', remainingSessions: 4 }], ['c-2', 0, null],
    ]);
  });

  it('한 쪽 읽기는 active·cursor·limit을 보내고 다음 커서를 돌려준다', async () => {
    const { fetcher, sent } = fakeFetch(
      json(200, { items: [row({ active: false })], nextCursor: 'n2' }),
      json(200, { items: [row({ id: 'c-2' })], nextCursor: null }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    const page = await api.listPage('', { active: false, limit: 50 });
    expect([page.items[0]!.active, page.nextCursor]).toEqual([false, 'n2']);
    expect(await api.listPage('', { active: true, limit: 50, cursor: 'n2' })).toMatchObject({ items: [{ id: 'c-2' }], nextCursor: null });
    expect(sent.map((s) => s.url)).toEqual(['/api/customers?limit=50&active=false', '/api/customers?limit=50&cursor=n2&active=true']);
  });

  it('비활성 포함 목록은 includeInactive=true를 보낸다(W5 비활성 칩)', async () => {
    const { fetcher, sent } = fakeFetch(json(200, { items: [row({ active: false })], nextCursor: null }));
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect((await api.list('', { includeInactive: true }))[0]!.active).toBe(false);
    expect(sent[0]!.url).toBe('/api/customers?limit=100&includeInactive=true');
  });

  it('예정 예약 수는 고객의 예약 목록(when=upcoming, 100건)을 읽어 세고, 다음 쪽이 있으면 more다(M6-R9)', async () => {
    const { fetcher, sent } = fakeFetch(
      json(200, { success: true, data: { appointments: [{ id: 'a-1' }, { id: 'a-2' }], nextCursor: null }, error: null }),
      json(200, { success: true, data: { appointments: [{ id: 'a-3' }], nextCursor: 'n1' }, error: null }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.countUpcoming('c-1')).toEqual({ count: 2, more: false });
    expect(await api.countUpcoming('c-1')).toEqual({ count: 1, more: true });
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ['GET', '/api/customers/c-1/appointments?when=upcoming&limit=100'],
      ['GET', '/api/customers/c-1/appointments?when=upcoming&limit=100'],
    ]);
  });

  it('합치기는 남는 고객 아래 merges에 두 version·카드와 키를 보내고, 버전 충돌은 CustomerConflictError다(M6-R10)', async () => {
    const { fetcher, sent } = fakeFetch(
      json(200, { success: true, data: { customer: row({ id: 'c-9' }), moved: { appointments: 2, notes: 1, walletEntries: 0, passes: 0, smsMessages: 0, cards: 1 } }, error: null }),
      json(409, { success: false, data: null, error: { code: 'VERSION_CONFLICT', message: '서버 문구', details: {} } }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    const body = { fromCustomerId: 'c-1', fromCustomerVersion: 3, customerVersion: 5, actionCardId: 'card-1' };
    const merged = await api.merge('c-9', body, { idempotencyKey: 'k-1' });
    expect([merged.customer.id, merged.moved.appointments]).toEqual(['c-9', 2]);
    await expect(api.merge('c-9', body, { idempotencyKey: 'k-2' })).rejects.toBeInstanceOf(CustomerConflictError);
    expect(sent.map((s) => [s.method, s.url, s.body, s.headers['Idempotency-Key']])).toEqual([
      ['POST', '/api/customers/c-9/merges', body, 'k-1'],
      ['POST', '/api/customers/c-9/merges', body, 'k-2'],
    ]);
  });

  it('예약·방문 이력은 when=upcoming|past로 따로 읽고, 지난 방문은 차감을 그대로 옮긴다(ST-M6-21·22)', async () => {
    const appt = (id: string, extra: object) => ({ id, startAt: '2026-11-18T02:00:00Z', menuName: '합성 관리', status: 'completed', ...extra });
    const deduction = { entryId: 'e-1', unitType: 'sessions', passName: '합성 10회권', amount: 1, cancelled: true };
    const { fetcher, sent } = fakeFetch(
      json(200, { success: true, data: { appointments: [appt('a-1', { status: 'scheduled' })], nextCursor: null }, error: null }),
      json(200, { success: true, data: { appointments: [appt('a-2', { menuName: null, deductions: [deduction] })], nextCursor: 'p2' }, error: null }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.listVisits('c-1', 'upcoming', { limit: 100 })).toEqual({
      items: [{ id: 'a-1', startsAt: '2026-11-18T02:00:00Z', menu: '합성 관리', status: 'scheduled' }], nextCursor: null,
    });
    expect(await api.listVisits('c-1', 'past', { cursor: 'p1' })).toEqual({
      items: [{ id: 'a-2', startsAt: '2026-11-18T02:00:00Z', menu: null, status: 'completed', deductions: [deduction] }], nextCursor: 'p2',
    });
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ['GET', '/api/customers/c-1/appointments?when=upcoming&limit=100'],
      ['GET', '/api/customers/c-1/appointments?when=past&limit=20&cursor=p1'],
    ]);
  });

  it('활성 바꾸기는 고객 PATCH에 version·active와 키를 보내고, 버전 충돌은 CustomerConflictError다(BEA-173, api-rules R2)', async () => {
    const { fetcher, sent } = fakeFetch(
      json(200, row({ version: 4, active: false })),
      fail(409, 'VERSION_CONFLICT', { currentVersion: 5 }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect((await api.setActive('c-1', false, { version: 3, idempotencyKey: 'k-1' })).active).toBe(false);
    expect(sent[0]).toMatchObject({ method: 'PATCH', url: '/api/customers/c-1', body: { active: false, version: 3 } });
    expect(sent[0]!.headers['Idempotency-Key']).toBe('k-1');
    expect(await api.setActive('c-1', true, { version: 4 }).catch((e: unknown) => e)).toBeInstanceOf(CustomerConflictError);
  });

  it('상세 404는 null, 고치기는 읽은 version과 키를 보내고 409·422를 옮긴다', async () => {
    const { fetcher, sent } = fakeFetch(
      fail(404, 'NOT_FOUND'),
      json(200, row({ version: 3, memo: '새 메모' })),
      fail(409, 'VERSION_CONFLICT', { currentVersion: 5 }),
      fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'phone', code: 'PHONE_INVALID_FORMAT' }] }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.get('none')).toBeNull();
    const saved = await api.update('c-1', { memo: '새 메모' }, { version: 2, idempotencyKey: 'k-1' });
    expect(saved).toMatchObject({ id: 'c-1', memo: '새 메모', version: 3, active: true });
    expect(sent[1]).toMatchObject({ method: 'PATCH', body: { memo: '새 메모', version: 2 } });
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-1');
    expect(await api.update('c-1', { memo: 'x' }, { version: 2 }).catch((e: unknown) => e)).toBeInstanceOf(CustomerConflictError);
    const invalid = await api.create({ name: '합성', phone: '12' }).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(CustomerValidationError);
    expect((invalid as CustomerValidationError).errors).toEqual([{ field: 'phone', code: 'PHONE_INVALID_FORMAT' }]);
  });

  it('동명이인 확인은 키 없이 보내고, 수정 중이면 자기 자신을 뺀다', async () => {
    const candidate = { customerId: 'c-9', name: '합성 고객', phone: null, hint: 'phone_missing', active: false };
    const { fetcher, sent } = fakeFetch(json(200, { needsReview: true, candidates: [candidate] }));
    const api = createHttpCustomerApi(createHttp(fetcher));
    const r = await api.checkSameName({ id: 'c-1', name: '합성 고객', phone: null });
    expect(r).toEqual({ needsReview: true, candidates: [candidate] });
    expect(sent[0]!.body).toEqual({ name: '합성 고객', phone: null, excludeId: 'c-1' });
    expect(sent[0]!.headers['Idempotency-Key']).toBeUndefined();
  });

  it('rev.3.1: 동네·수신 거부·번호 종류를 받고, 같은 번호 409는 기존 고객 id와 함께 옮긴다', async () => {
    const { fetcher, sent } = fakeFetch(
      json(200, row({ neighborhood: '합성동', smsOptOut: true, phoneKind: 'landline' })),
      fail(409, 'PHONE_IN_USE', { customerId: 'c-7', active: false }),
      fail(409, 'PHONE_IN_USE', {}),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.get('c-1')).toMatchObject({ neighborhood: '합성동', smsOptOut: true, phoneKind: 'landline' });
    const taken = await api.create({ name: '합성', phone: '01000000001', firstNote: '첫 방문' }).catch((e: unknown) => e);
    expect(taken).toBeInstanceOf(CustomerPhoneInUseError);
    expect(taken).toMatchObject({ customerId: 'c-7', active: false });
    expect(sent[1]!.body).toEqual({ name: '합성', phone: '01000000001', firstNote: '첫 방문' });
    const race = await api.update('c-1', { phone: '01000000002' }, { version: 2 }).catch((e: unknown) => e);
    expect(race).toMatchObject({ customerId: null, active: null });
  });

  it('기록 목록·추가는 기록 경로로, 수신 거부는 고객 PATCH로 보낸다', async () => {
    const note = { id: 'n-1', content: '합성 기록', createdAt: '2026-11-29T01:00:00Z' };
    const { fetcher, sent } = fakeFetch(
      json(200, { items: [note], nextCursor: 'nx' }),
      json(201, note),
      json(200, row({ smsOptOut: true, version: 3 })),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.listNotes('c-1', 'cur')).toEqual({ items: [{ id: 'n-1', content: '합성 기록', createdAt: '2026-11-29T01:00:00Z' }], nextCursor: 'nx' });
    expect(sent[0]!.url).toBe('/api/customers/c-1/notes?limit=20&cursor=cur');
    await api.addNote('c-1', '합성 기록', { idempotencyKey: 'k-n' });
    expect(sent[1]).toMatchObject({ method: 'POST', url: '/api/customers/c-1/notes', body: { content: '합성 기록' } });
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-n');
    expect(await api.setSmsOptOut('c-1', true, { version: 2 })).toMatchObject({ smsOptOut: true, version: 3 });
    expect(sent[2]).toMatchObject({ method: 'PATCH', url: '/api/customers/c-1', body: { smsOptOut: true, version: 2 } });
  });
});

describe('고객 실제 어댑터 — 공통 응답(success·data·error)', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const ok = (status: number, data: unknown) =>
    new Response(JSON.stringify({ success: true, data, error: null }), { status, headers: { 'Content-Type': ENVELOPE } });
  const bad = (status: number, code: string, details: unknown = {}) =>
    new Response(JSON.stringify({ success: false, data: null, error: { code, message: '서버 문구', details } }), { status, headers: { 'Content-Type': ENVELOPE } });
  const note = { id: 'n-1', content: '합성 기록', createdAt: '2026-11-29T01:00:00Z' };

  it('W1·W2: 9개 호출 모두 공통 표현을 요청하고, data 안 리소스 이름을 풀어 지금과 같은 값을 돌려준다', async () => {
    const candidate = { customerId: 'c-9', name: '합성 고객', phone: null, hint: 'phone_missing', active: true };
    const { fetcher, sent } = fakeFetch(
      ok(200, { customers: [row()], nextCursor: null }),
      ok(200, { customer: row() }),
      ok(200, { needsReview: true, candidates: [candidate] }),
      ok(200, { notes: [note], nextCursor: 'nx' }),
      ok(201, { customer: row({ id: 'c-2', version: 1 }) }),
      ok(200, { customer: row({ version: 3, memo: '새 메모' }) }),
      ok(200, { customer: row({ version: 4, active: false }) }),
      ok(200, { customer: row({ version: 5, smsOptOut: true }) }),
      ok(201, { note }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect((await api.list('')).map((c) => c.id)).toEqual(['c-1']);
    const got = await api.get('c-1');
    expect(got).toMatchObject({ id: 'c-1' });
    expect(got).not.toHaveProperty('visits');
    expect(await api.checkSameName({ name: '합성 고객', phone: null })).toEqual({ needsReview: true, candidates: [candidate] });
    expect(await api.listNotes('c-1')).toEqual({ items: [{ id: 'n-1', content: '합성 기록', createdAt: '2026-11-29T01:00:00Z' }], nextCursor: 'nx' });
    expect(await api.create({ name: '합성 고객' })).toMatchObject({ id: 'c-2', version: 1 });
    expect(await api.update('c-1', { memo: '새 메모' }, { version: 2 })).toMatchObject({ memo: '새 메모', version: 3 });
    expect(await api.setActive('c-1', false, { version: 3 })).toMatchObject({ active: false, version: 4 });
    expect(await api.setSmsOptOut('c-1', true, { version: 4 })).toMatchObject({ smsOptOut: true, version: 5 });
    expect(await api.addNote('c-1', '합성 기록')).toMatchObject({ id: 'n-1', content: '합성 기록' });

    expect(sent.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
      'GET /api/customers', 'GET /api/customers/c-1', 'POST /api/customers/same-name-check', 'GET /api/customers/c-1/notes',
      'POST /api/customers', 'PATCH /api/customers/c-1', 'PATCH /api/customers/c-1', 'PATCH /api/customers/c-1',
      'POST /api/customers/c-1/notes',
    ]);
    for (const s of sent) expect(s.headers.Accept).toBe(`${ENVELOPE}, application/json;q=0.9`);
  });

  it('W3-쓰기: 공통 오류도 지금 오류 클래스로 옮긴다(409 같은 번호·버전 충돌, 422 칸 오류)', async () => {
    const { fetcher } = fakeFetch(
      bad(409, 'PHONE_IN_USE', { customerId: 'c-7', active: true }),
      bad(409, 'VERSION_CONFLICT', { currentVersion: 5 }),
      bad(422, 'VALIDATION_FAILED', { fields: [{ field: 'name', code: 'NAME_REQUIRED' }] }),
      bad(409, 'VERSION_CONFLICT', { currentVersion: 6 }),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.create({ name: '합성', phone: '01000000001' }).catch((e: unknown) => e)).toMatchObject({ customerId: 'c-7', active: true });
    expect(await api.update('c-1', { memo: 'x' }, { version: 2 }).catch((e: unknown) => e)).toBeInstanceOf(CustomerConflictError);
    const invalid = await api.create({ name: ' ' }).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(CustomerValidationError);
    expect((invalid as CustomerValidationError).errors).toEqual([{ field: 'name', code: 'NAME_REQUIRED' }]);
    expect(await api.setActive('c-1', false, { version: 5 }).catch((e: unknown) => e)).toBeInstanceOf(CustomerConflictError);
  });

  it('W3: 공통 오류도 지금처럼 읽는다(상세 404는 null, 그 밖은 code를 가진 HttpError)', async () => {
    const { fetcher } = fakeFetch(bad(404, 'NOT_FOUND'), bad(401, 'UNAUTHENTICATED'));
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.get('none')).toBeNull();
    expect(await api.list('').catch((e: unknown) => e)).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });

  it('W4: 성공 상태인데 공통 표현이 깨져 있으면(success가 true가 아님) 연결 실패로 본다', async () => {
    const broken = new Response(JSON.stringify({ success: false, data: { customer: row() }, error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });
    const { fetcher } = fakeFetch(broken);
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.get('c-1').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
  });

  it('W4: data 안 리소스 이름이 계약과 다르면 TypeError 대신 연결 실패로 본다(#168 리뷰)', async () => {
    const { fetcher } = fakeFetch(
      ok(200, { items: [row()], nextCursor: null }),
      ok(200, { notes: 'x', nextCursor: null }),
      ok(200, { item: row() }),
      ok(201, { customer: null }),
      ok(201, {}),
    );
    const api = createHttpCustomerApi(createHttp(fetcher));
    expect(await api.list('').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.listNotes('c-1').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.get('c-1').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.create({ name: '합성' }).catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.addNote('c-1', '합성 기록').catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
  });
});

describe('설정 실제 어댑터 — 세션 주소·공통 응답(success·data·error)', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const ok = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data, error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });
  const hours = { '1': [{ open: '10:00', close: '19:00' }] };
  const info = { refundPolicy: '합성 환불', naverPlaceUrl: null, instagramUrl: null, landingUrl: null, locationText: null, ownerContactPhone: '01000000000' };

  it('SW1: 설정 6개는 세션 주소로 공통 표현을 요청하고, data를 풀어 지금과 같은 값을 돌려준다', async () => {
    const { fetcher, sent } = fakeFetch(
      ok({ businessHours: [{ weekday: 1, windows: hours['1'] }] }),
      ok({ businessHours: null }),
      ok({ shopInfo: info }),
      ok({ shopInfo: info }),
      ok({ requireStaffSelection: false }),
      ok({ requireStaffSelection: true }),
    );
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.getBusinessHours()).toEqual(hours);
    expect(await api.putBusinessHours(null, { idempotencyKey: 'k-h' })).toBeNull();
    expect(await api.getShopInfo()).toEqual(info);
    expect(await api.putShopInfo(info)).toEqual(info);
    expect(await api.getAppointmentRules()).toEqual({ requireStaffSelection: false });
    expect(await api.saveAppointmentRules({ requireStaffSelection: true })).toEqual({ requireStaffSelection: true });

    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /api/settings/business-hours', 'PUT /api/settings/business-hours', 'GET /api/settings/shop-info',
      'PUT /api/settings/shop-info', 'GET /api/settings/appointment-rules', 'PUT /api/settings/appointment-rules',
    ]);
    for (const s of sent) expect(s.headers.Accept).toBe(`${ENVELOPE}, application/json;q=0.9`);
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-h');
  });

  it('SW1-b(영업시간 2단계): 저장 본문은 요일 배열(월요일부터, 빈 요일 뺌)로 보내고, 1단계 서버 모양(요일 키 객체)도 읽는다', async () => {
    const days = [{ weekday: 1, windows: hours['1'] }];
    const { fetcher, sent } = fakeFetch(ok({ businessHours: days }), ok({ businessHours: hours }), ok({ businessHours: [] }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.getBusinessHours()).toEqual(hours);
    const mixed = { '6': [{ open: '11:00', close: '17:00' }], '3': [], ...hours };
    expect(await api.putBusinessHours(mixed, { idempotencyKey: 'k-h' })).toEqual(hours);
    expect(sent[1]!.body).toEqual({ businessHours: [...days, { weekday: 6, windows: mixed['6'] }] });
    expect(await api.getBusinessHours()).toEqual({});
  });

  it('SW2: data 모양이 계약과 다르면 TypeError 대신 연결 실패로 본다', async () => {
    const { fetcher } = fakeFetch(ok({ hours }), ok({ info }), ok({ requireStaffSelection: 'yes' }), ok({ businessHours: '합성 잘못된 값' }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.getBusinessHours().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.getShopInfo().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.getAppointmentRules().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(await api.putBusinessHours(null).catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
  });

  it('SW3: 휴무 3개는 세션 주소로 공통 표현을 요청하고, 목록·추가를 풀어 주고, 삭제 404는 SettingsNotFoundError다', async () => {
    const closure = { id: 'cl-1', kind: 'weekly', weekday: 7, startDate: null, endDate: null, note: '합성 휴무' };
    const notFound = new Response(JSON.stringify({ success: false, data: null, error: { code: 'NOT_FOUND', message: '서버 문구', details: {} } }),
      { status: 404, headers: { 'Content-Type': ENVELOPE } });
    const { fetcher, sent } = fakeFetch(ok({ closures: [closure] }), ok({ closure }), new Response(null, { status: 204 }), notFound, ok({ items: [] }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.listClosures()).toEqual([closure]);
    expect(await api.addClosure({ kind: 'weekly', weekday: 7 }, { idempotencyKey: 'k-c' })).toEqual(closure);
    expect(await api.removeClosure('cl-1')).toBeUndefined();
    expect(await api.removeClosure('cl-2').catch((e: unknown) => e)).toBeInstanceOf(SettingsNotFoundError);
    expect(await api.listClosures().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(sent.map((s) => `${s.method} ${s.url}`).slice(0, 3)).toEqual(['GET /api/closures', 'POST /api/closures', 'DELETE /api/closures/cl-1']);
    for (const s of sent) expect(s.headers.Accept).toBe(`${ENVELOPE}, application/json;q=0.9`);
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-c');
  });

  it('SW4: 메뉴·담당자 6개는 세션 주소로 공통 표현을 요청하고, menus·menu·staff(목록·하나)를 풀어 지금과 같은 값을 돌려준다', async () => {
    const menu = { id: 'm-1', name: '합성 메뉴', active: true, version: 1 };
    const member = { id: 'st-1', name: '합성 담당', active: true, version: 1 };
    const { fetcher, sent } = fakeFetch(ok({ menus: [menu] }), ok({ menu }), ok({ menu }), ok({ staff: [member] }), ok({ staff: member }), ok({ staff: member }), ok({ staff: member }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    expect(await api.listMenus({ includeInactive: true })).toEqual([menu]);
    expect(await api.addMenu({ name: '합성 메뉴' }, { idempotencyKey: 'k-m' })).toEqual(menu);
    expect(await api.updateMenu('m-1', { version: 1, name: '합성 메뉴' })).toEqual(menu);
    expect(await api.listStaff()).toEqual([member]);
    expect(await api.addStaff({ name: '합성 담당' })).toEqual(member);
    expect(await api.updateStaff('st-1', { version: 1, name: '합성 담당' })).toEqual(member);
    expect(await api.listStaff().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(sent.map((s) => `${s.method} ${s.url}`).slice(0, 6)).toEqual([
      'GET /api/menus?includeInactive=true', 'POST /api/menus', 'PATCH /api/menus/m-1', 'GET /api/staff', 'POST /api/staff', 'PATCH /api/staff/st-1',
    ]);
    for (const s of sent) expect(s.headers.Accept).toBe(`${ENVELOPE}, application/json;q=0.9`);
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-m');
  });

  it('SW4 1단계 호환: 담당자 하나는 옛 서버(staffMember만)·전환 서버(둘 다)·새 서버(staff만) 응답을 모두 읽는다', async () => {
    const member = { id: 'st-1', name: '합성 담당', active: true, version: 1 };
    const { fetcher } = fakeFetch(ok({ staffMember: member }), ok({ staff: member, staffMember: member }), ok({ staff: member }));
    const api = createHttpSettingsApi(createHttp(fetcher));
    for (let i = 0; i < 3; i++) expect(await api.addStaff({ name: '합성 담당' })).toEqual(member);
  });
});

describe('문자 양식 실제 API(계약 #116, 서버 #118)', () => {
  const row = { id: 'tpl-1', key: 'pre_visit', body: '{고객 이름}님 안내', byteLength: 18, messageType: 'SMS', version: 2, updatedAt: '2026-11-30T07:00:00.000Z' };

  it('세션 주소(매장 ID 없음)로 목록을 읽고, 고치기는 PATCH + 키 + version, 화면 모델만 돌려준다', async () => {
    const { fetcher, sent } = fakeFetch(json(200, { items: [row] }), json(200, { ...row, body: '새 문구', version: 3 }));
    const api = createHttpSmsTemplateApi(createHttp(fetcher));
    expect(await api.list()).toEqual([{ id: 'tpl-1', key: 'pre_visit', body: '{고객 이름}님 안내', version: 2 }]);
    expect(await api.update('tpl-1', '새 문구', { version: 2, idempotencyKey: 'k-1' })).toEqual({ id: 'tpl-1', key: 'pre_visit', body: '새 문구', version: 3 });
    expect(sent.map((s) => [s.method, s.url])).toEqual([['GET', '/api/sms-templates'], ['PATCH', '/api/sms-templates/tpl-1']]);
    expect(sent[1]!.headers['Idempotency-Key']).toBe('k-1');
    expect(sent[1]!.body).toEqual({ body: '새 문구', version: 2 });
  });

  it('409는 최신 양식을 담은 충돌 오류로, 422 TEMPLATE_INVALID는 이유·위치를 담은 오류로 바꾼다', async () => {
    const { fetcher } = fakeFetch(
      fail(409, 'VERSION_CONFLICT', { current: { ...row, body: '다른 곳 문구', version: 5 } }),
      fail(422, 'TEMPLATE_INVALID', { reason: 'DISALLOWED_VARIABLE', index: 3, variable: '남은 횟수' }),
      fail(404, 'TEMPLATE_NOT_FOUND'),
    );
    const api = createHttpSmsTemplateApi(createHttp(fetcher));
    const conflict = await api.update('tpl-1', 'x', { version: 2 }).catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(SmsTemplateConflictError);
    expect((conflict as SmsTemplateConflictError).current).toEqual({ id: 'tpl-1', key: 'pre_visit', body: '다른 곳 문구', version: 5 });
    const invalid = await api.update('tpl-1', 'x', { version: 2 }).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(SmsTemplateInvalidError);
    expect([(invalid as SmsTemplateInvalidError).reason, (invalid as SmsTemplateInvalidError).detail]).toEqual(['DISALLOWED_VARIABLE', { index: 3, variable: '남은 횟수', byteLength: undefined }]);
    const missing = await api.update('tpl-1', 'x', { version: 2 }).catch((e: unknown) => e);
    expect([missing instanceof HttpError, (missing as HttpError).status]).toEqual([true, 404]);
  });
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data, error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });

  it('공통 표현을 요청해 smsTemplates·smsTemplate를 풀고, 공통 오류 409도 최신 양식 충돌로 바꾼다, 모양이 다르면 연결 실패', async () => {
    const conflict = new Response(JSON.stringify({ success: false, data: null, error: { code: 'VERSION_CONFLICT', message: '서버 문구', details: { current: { ...row, version: 5 } } } }),
      { status: 409, headers: { 'Content-Type': ENVELOPE } });
    const { fetcher, sent } = fakeFetch(ok({ smsTemplates: [row] }), ok({ smsTemplate: { ...row, version: 3 } }), conflict, ok({ items: [row] }));
    const api = createHttpSmsTemplateApi(createHttp(fetcher));
    expect(await api.list()).toEqual([{ id: 'tpl-1', key: 'pre_visit', body: '{고객 이름}님 안내', version: 2 }]);
    expect((await api.update('tpl-1', '{고객 이름}님 안내', { version: 2 })).version).toBe(3);
    const stale = await api.update('tpl-1', 'x', { version: 2 }).catch((e: unknown) => e);
    expect((stale as SmsTemplateConflictError).current?.version).toBe(5);
    expect(await api.list().catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    for (const s of sent) expect(s.headers.Accept).toBe(`${ENVELOPE}, application/json;q=0.9`);
  });
});
