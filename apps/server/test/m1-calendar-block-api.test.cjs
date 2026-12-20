// BEA-179 캘린더 차단 — 실제 PostgreSQL + Nest 앱으로 설계 09 "확인 기준"을 확인한다. 합성 데이터만(절대 규칙 8).
// 등록·제거(D3), 예약 등록·이동의 OVERLAP_BLOCK 경고(Q1, S3 rev.3.1 — 거부하지 않고 저장)와 예외(Q2·메모만), 조회 blocks·blockedBy(D5), 숨긴 담당자가 걸린 차단(D6),
// 두 연결의 커밋 순서(매장 쓰기 잠금 Q3), 매장 격리·RLS·지연 제약.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppointmentM1Controller } = require('../dist/appointments-m1/appointment-m1.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CalendarBlockController } = require('../dist/calendar-blocks/calendar-block.controller.js');
const { CalendarBlockService } = require('../dist/calendar-blocks/calendar-block.service.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = 'ab'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB, customerA, customerB, staffA, staffB, staffOff, staffOther] = Array.from({ length: 10 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic BA'), ($2, 'Synthetic BB')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $3, '합성 고객', 'web_manual'), ($2, $4, '합성 B', 'web_manual')`,
    [customerA, customerB, shopA, shopB]);
  await admin.query(`INSERT INTO crm.staff (id, shop_id, name, active, created_at) VALUES
    ($1, $5, 'SA', true, '2026-01-01T00:00:00Z'), ($2, $5, 'SB', true, '2026-01-02T00:00:00Z'),
    ($3, $5, 'S-off', false, '2026-01-03T00:00:00Z'), ($4, $6, 'S-other', true, '2026-01-01T00:00:00Z')`,
  [staffA, staffB, staffOff, staffOther, shopA, shopB]);
  // 월~토 09:00~22:00(서울), 일요일 휴무.
  const week = Object.fromEntries([1, 2, 3, 4, 5, 6].map((d) => [d, [{ open: '09:00', close: '22:00' }]]));
  for (const shop of [shopA, shopB]) await admin.query('UPDATE crm.shop SET business_hours = $2 WHERE id = $1', [shop, JSON.stringify(week)]);

  class TestModule {}
  Module({
    controllers: [AppointmentM1Controller, CalendarBlockController],
    providers: [DatabaseService, AppointmentM1Service, CalendarBlockService],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    // 연결과 부모 차단은 한 트랜잭션에서 지운다 — 연결만 먼저 지우면 지연 제약(지정 차단 = 연결 1개 이상)이 커밋에서 막는다.
    await admin.query('BEGIN');
    for (const table of ['calendar_block_staff', 'calendar_block']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    await admin.query('COMMIT');
    for (const table of ['idempotency_key', 'appointment', 'staff', 'customer', 'shop_closure', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.event_log WHERE shop_id IN ($1, $2)', [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);
const A = '/api';

async function call(method, path, { cookie = ownerA, bearer, accept, body, key = randomUUID() } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (accept) headers.Accept = accept;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return {
    status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed'),
    type: res.headers.get('content-type')?.split(';')[0],
  };
}
// 서울 시각. 2027-02-01은 월요일.
const at = (day, hhmm) => `2027-02-${day}T${hhmm}:00+09:00`;
const block = (body, opts) => call('POST', `${A}/calendar-blocks`, { body: { allStaff: false, staffIds: [staffA], memo: null, ...body }, ...opts });
const removeBlock = (id, version, opts) => call('DELETE', `${A}/calendar-blocks/${id}?version=${version}`, opts);
const book = (overrides) => call('POST', `${A}/appointments`, { body: { customerId: customerA, staffId: staffA, startAt: at('01', '10:00'), durationMin: 60, ...overrides } });
// 캘린더 화면처럼 예약 목록(늘 공통 응답)과 차단 목록을 따로 읽는다(#162, 묶음 조회는 지웠다).
async function calendar(from, to = from, cookie) {
  const range = `from=${from}&to=${to}&limit=100`;
  const appointments = await call('GET', `${A}/appointments?${range}`, { cookie });
  const blocks = await call('GET', `${A}/calendar-blocks?${range}`, { cookie });
  return { status: appointments.status, body: { appointments: appointments.body.data.appointments, blocks: blocks.body.items } };
}

test('등록 201: UTC 시각·전체는 빈 staffIds·메모 정리, 같은 키 재생, 입력 오류는 422', async () => {
  const key = randomUUID();
  const body = { startAt: at('01', '12:00'), endAt: at('01', '13:00'), allStaff: true, staffIds: [], memo: ' 점심 ' };
  const made = await call('POST', `${A}/calendar-blocks`, { body, key });
  assert.equal(made.status, 201);
  const { id, createdAt, updatedAt, ...rest } = made.body;
  assert.ok(id && createdAt && updatedAt);
  assert.deepEqual(rest, { startAt: '2027-02-01T03:00:00.000Z', endAt: '2027-02-01T04:00:00.000Z', allStaff: true, staffIds: [], memo: '점심', version: 1 });
  const again = await call('POST', `${A}/calendar-blocks`, { body, key });
  assert.deepEqual([again.status, again.replayed, again.body], [201, 'true', made.body]);

  const cases = [
    [{ startAt: at('01', '13:00'), endAt: at('01', '13:00') }, { field: 'endAt', code: 'INVALID_PERIOD' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), allStaff: true, staffIds: [staffA] }, { field: 'staffIds', code: 'MUST_BE_EMPTY' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), staffIds: [] }, { field: 'staffIds', code: 'REQUIRED' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), staffIds: [staffA, staffA] }, { field: 'staffIds', code: 'DUPLICATE' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), staffIds: [staffOther] }, { field: 'staffIds', code: 'NOT_FOUND' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), staffIds: [staffOff] }, { field: 'staffIds', code: 'INACTIVE' }],
    [{ startAt: '2027-02-01T13:00:00', endAt: at('01', '14:00') }, { field: 'startAt', code: 'INVALID_DATETIME' }],
    [{ startAt: at('01', '13:00'), endAt: at('01', '14:00'), status: 'removed' }, { field: 'status', code: 'UNKNOWN_FIELD' }],
  ];
  for (const [over, expected] of cases) {
    const res = await block(over);
    assert.equal(res.status, 422, JSON.stringify(over));
    assert.equal(res.body.code, 'VALIDATION_FAILED');
    assert.deepEqual(res.body.details.fields[0], expected);
  }
});

/** 저장 응답의 차단 겹침 경고 대상(없으면 []). */
const blockedOf = (res) => res.body.warnings.find((w) => w.code === 'OVERLAP_BLOCK')?.relatedIds ?? [];

test('담당자 A 차단: A 등록·이동은 저장 + OVERLAP_BLOCK, B는 경고 없음, 정리만 겹쳐도 경고, 맞닿으면 없음, 메모만 고치면 판정 없음', async () => {
  const b = await block({ startAt: at('02', '14:00'), endAt: at('02', '16:00') });
  assert.equal(b.status, 201);
  const clash = await book({ startAt: at('02', '15:00') });
  assert.deepEqual([clash.status, blockedOf(clash)], [201, [b.body.id]]);
  assert.deepEqual(blockedOf(await book({ startAt: at('02', '15:00'), staffId: staffB })), [], '다른 담당자는 경고 없음');
  assert.deepEqual(blockedOf(await book({ startAt: at('02', '12:50'), cleanupMin: 20 })), [b.body.id], '정리(~14:10)만 겹쳐도 경고');
  assert.deepEqual(blockedOf(await book({ startAt: at('02', '16:00') })), [], '차단 끝과 예약 점유 시작이 맞닿음');
  const early = await book({ startAt: at('02', '13:00'), staffId: staffB });
  assert.deepEqual(blockedOf(early), [], 'B는 대상이 아님');

  const toA = await call('PATCH', `${A}/appointments/${early.body.id}`, { body: { version: 1, staffId: staffA, startAt: at('02', '13:30') } });
  assert.deepEqual([toA.status, blockedOf(toA)], [200, [b.body.id]], 'A로 옮겨 겹치면 경고');
  const memo = await call('PATCH', `${A}/appointments/${early.body.id}`, { body: { version: 2, memo: '메모만' } });
  assert.deepEqual([memo.status, memo.body.warnings, memo.body.blockedBy], [200, [], [b.body.id]], '판정은 없지만 조회 표시는 남는다');
});

test('매장 전체 차단은 나중에 추가한 담당자·미지정 예약에도 적용, 자정을 넘는 차단, 겹친 차단은 모두 반환', async () => {
  const all = await block({ startAt: at('03', '21:00'), endAt: at('04', '10:00'), allStaff: true, staffIds: [] });
  const late = randomUUID();
  await admin.query("INSERT INTO crm.staff (id, shop_id, name) VALUES ($1, $2, 'S-late')", [late, shopA]);
  assert.deepEqual(blockedOf(await book({ startAt: at('03', '21:00'), staffId: late, durationMin: 30 })), [all.body.id]);
  assert.deepEqual(blockedOf(await book({ startAt: at('04', '09:00'), staffId: staffB })), [all.body.id], '자정 다음 날 아침');
  const second = await block({ startAt: at('04', '09:30'), endAt: at('04', '11:00') });
  const both = await book({ startAt: at('04', '09:00'), durationMin: 60 });
  assert.deepEqual(blockedOf(both), [all.body.id, second.body.id], '시작·id 순');
  const unassigned = await book({ startAt: at('04', '09:00'), staffId: null });
  assert.deepEqual(blockedOf(unassigned), [all.body.id, second.body.id], '미지정 예약은 담당자 차단(A)도 대상');
  assert.deepEqual((await call('GET', `${A}/appointments/${unassigned.body.id}`)).body.blockedBy, [all.body.id, second.body.id]);
});

test('기존 예약은 그대로, blocks·blockedBy만 달라진다 → 제거하면 표시가 사라지고 다시 예약된다', async () => {
  const appt = await book({ startAt: at('05', '10:00') });
  const before = (await calendar('2027-02-05')).body.appointments.find((a) => a.id === appt.body.id);
  assert.deepEqual(before.blockedBy, []);
  const b = await block({ startAt: at('05', '10:30'), endAt: at('05', '12:00') });
  assert.equal(b.status, 201, '기존 예약과 겹쳐도 등록');
  const day = (await calendar('2027-02-05')).body;
  const after = day.appointments.find((a) => a.id === appt.body.id);
  assert.deepEqual(after.blockedBy, [b.body.id]);
  assert.equal(after.version, 1);
  assert.deepEqual({ ...after, blockedBy: [] }, before, '예약 내용·상태·버전 그대로');
  assert.deepEqual(day.blocks.map((x) => x.id), [b.body.id]);
  const list = () => call('GET', `${A}/appointments?from=2027-02-05&to=2027-02-05`);
  assert.deepEqual((await list()).body.data.appointments.find((a) => a.id === appt.body.id).blockedBy, [b.body.id]);
  assert.deepEqual((await call('GET', `${A}/appointments/${appt.body.id}`)).body.blockedBy, [b.body.id], '상세도 같은 판정');

  assert.equal((await removeBlock(b.body.id, 1)).status, 204);
  const cleared = (await calendar('2027-02-05')).body;
  assert.deepEqual([cleared.blocks, cleared.appointments.find((a) => a.id === appt.body.id).blockedBy], [[], []]);
  assert.deepEqual((await list()).body.data.appointments.find((a) => a.id === appt.body.id).blockedBy, []);
  assert.deepEqual(blockedOf(await book({ startAt: at('05', '11:00') })), [], '제거한 차단은 경고하지 않는다');
});

test('취소 되살리기는 차단으로 거부하지 않고(Q2) blockedBy로 표시, 취소·무효는 blockedBy 빈 배열', async () => {
  const appt = await book({ startAt: at('06', '10:00') });
  assert.equal((await call('PATCH', `${A}/appointments/${appt.body.id}`, { body: { version: 1, status: 'cancelled' } })).status, 200);
  const b = await block({ startAt: at('06', '10:00'), endAt: at('06', '11:00') });
  assert.deepEqual((await calendar('2027-02-06')).body.appointments.find((a) => a.id === appt.body.id).blockedBy, [], '취소는 점유가 아니다');
  const revived = await call('PATCH', `${A}/appointments/${appt.body.id}`, { body: { version: 2, status: 'scheduled' } });
  assert.equal(revived.status, 200);
  assert.deepEqual(revived.body.blockedBy, [b.body.id]);
});

test('제거(D3): 같은 키·같은 버전 204 재생, 같은 키·다른 버전 422, 오래된 버전 409, 이미 제거 404, 버전 없음 422, 다른 매장 404', async () => {
  const b = await block({ startAt: at('08', '10:00'), endAt: at('08', '11:00') });
  const key = randomUUID();
  const first = await removeBlock(b.body.id, 1, { key });
  assert.equal(first.status, 204);
  const replay = await removeBlock(b.body.id, 1, { key });
  assert.deepEqual([replay.status, replay.replayed], [204, 'true']);
  assert.equal((await removeBlock(b.body.id, 2, { key })).body.code, 'IDEMPOTENCY_KEY_REUSED');
  const stale = await removeBlock(b.body.id, 1);
  assert.deepEqual([stale.status, stale.body.code, stale.body.details], [409, 'VERSION_CONFLICT', { currentVersion: 2 }]);
  const gone = await removeBlock(b.body.id, 2);
  assert.deepEqual([gone.status, gone.body.code], [404, 'NOT_FOUND']);
  assert.equal((await call('DELETE', `${A}/calendar-blocks/${b.body.id}`)).body.details.fields[0].code, 'REQUIRED');
  assert.equal((await removeBlock(randomUUID(), 1)).status, 404);
  const other = await block({ startAt: at('08', '12:00'), endAt: at('08', '13:00') });
  assert.equal((await call('DELETE', `${A}/calendar-blocks/${other.body.id}?version=1`, { cookie: ownerB })).status, 404);
  const { rows: [row] } = await admin.query('SELECT status, version FROM crm.calendar_block WHERE id = $1', [b.body.id]);
  assert.deepEqual(row, { status: 'removed', version: 2 });
  const { rows: links } = await admin.query('SELECT staff_id FROM crm.calendar_block_staff WHERE block_id = $1', [b.body.id]);
  assert.deepEqual(links, [{ staff_id: staffA }], '제거해도 대상 연결은 보존');
});

test('조회: 기간과 겹치는 활성 차단만 시작·id 순, 숨긴 담당자가 걸린 차단도 staffIds에 남는다(D6), 다른 매장 격리', async () => {
  const hidden = randomUUID();
  await admin.query("INSERT INTO crm.staff (id, shop_id, name, created_at) VALUES ($1, $2, 'S-hide', '2026-01-04T00:00:00Z')", [hidden, shopA]);
  const late = await block({ startAt: at('09', '15:00'), endAt: at('09', '16:00') });
  const early = await block({ startAt: at('08', '23:00'), endAt: at('09', '01:00'), staffIds: [hidden] });
  const removed = await block({ startAt: at('09', '12:00'), endAt: at('09', '13:00') });
  await removeBlock(removed.body.id, 1);
  await admin.query('UPDATE crm.staff SET active = false WHERE id = $1', [hidden]);
  await call('POST', `${A}/calendar-blocks`, { cookie: ownerB, body: { startAt: at('09', '10:00'), endAt: at('09', '11:00'), allStaff: true, staffIds: [] } });

  const day = (await calendar('2027-02-09')).body;
  assert.deepEqual(day.blocks.map((b) => b.id), [early.body.id, late.body.id], '전날 23시에 시작해 걸친 차단 포함, 제거·다른 매장 제외');
  assert.deepEqual(day.blocks[0].staffIds, [hidden]);
  const path = `${A}/calendar-blocks?from=2027-02-09&to=2027-02-09`;
  const first = await call('GET', path + '&limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items, [day.blocks[0]]);
  assert.ok(first.body.nextCursor);
  assert.deepEqual((await call('GET', path + '&limit=1&cursor=' + first.body.nextCursor)).body, { items: [day.blocks[1]], nextCursor: null });
  const theirs = (await call('GET', path, { cookie: ownerB })).body.items;
  assert.deepEqual([theirs.length, theirs.some(({ id }) => [early.body.id, late.body.id].includes(id))], [1, false], 'B 원장은 자기 매장 차단만 본다');
  assert.deepEqual((await call('GET', path, { cookie: '' })).status, 401);
  assert.equal((await call('GET', path + '&limit=0')).body.code, 'INVALID_LIMIT');
  assert.equal((await call('GET', path + '&cursor=*')).body.code, 'INVALID_CURSOR');
  assert.equal((await call('GET', `${A}/calendar-blocks?from=2027-02-30&to=2027-02-30`)).body.code, 'INVALID_RANGE');
});

test('차단 조회는 시작 날짜의 경계를 지키고 커서는 같은 밀리초 안의 차단도 구분한다', async () => {
  const path = `${A}/calendar-blocks?from=2027-03-05&to=2027-03-05&limit=1`;
  const start = '2027-03-05T00:00:00+09:00';
  await block({ startAt: '2027-03-04T23:00:00+09:00', endAt: start });
  const first = await block({ startAt: start, endAt: '2027-03-05T01:00:00+09:00' });
  const second = await block({ startAt: start, endAt: '2027-03-05T01:00:00+09:00' });
  await admin.query("UPDATE crm.calendar_block SET start_at = start_at + interval '100 microseconds' WHERE id = $1", [second.body.id]);
  const firstPage = (await call('GET', path)).body;
  assert.deepEqual(firstPage.items.map(({ id }) => id), [first.body.id]);
  const secondPage = (await call('GET', path + '&cursor=' + firstPage.nextCursor)).body;
  assert.deepEqual(secondPage.items.map(({ id }) => id), [second.body.id]);
  assert.equal(secondPage.nextCursor, null);
});

test('RLS: 앱 역할은 다른 매장 차단을 보지 못하고, 부모 차단을 물리 삭제할 수 없다', async () => {
  const b = await block({ startAt: at('10', '10:00'), endAt: at('10', '11:00') });
  const appRole = new Client({ connectionString: process.env.DATABASE_URL });
  await appRole.connect();
  try {
    await appRole.query('BEGIN');
    await appRole.query("SELECT set_config('app.shop_id', $1, true)", [shopB]);
    assert.equal((await appRole.query('SELECT 1 FROM crm.calendar_block WHERE id = $1', [b.body.id])).rowCount, 0);
    assert.equal((await appRole.query('SELECT 1 FROM crm.calendar_block_staff WHERE block_id = $1', [b.body.id])).rowCount, 0);
    await appRole.query('ROLLBACK');
    await appRole.query('BEGIN');
    await appRole.query("SELECT set_config('app.shop_id', $1, true)", [shopA]);
    await assert.rejects(appRole.query('DELETE FROM crm.calendar_block WHERE id = $1', [b.body.id]), /permission denied/);
    await appRole.query('ROLLBACK');
  } finally {
    await appRole.end();
  }
});

test('#85 역할: AI 실행기는 배정 매장 차단만 읽고 쓸 수 없다, 운영 감독은 모든 매장을 읽기만', async () => {
  const b = await block({ startAt: at('10', '14:00'), endAt: at('10', '15:00') });
  for (const [role, shop, visible] of [['bv_ai_executor', shopA, 1], ['bv_ai_executor', shopB, 0], ['bv_ops', shopB, 1]]) {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
      assert.equal((await admin.query('SELECT 1 FROM crm.calendar_block WHERE id = $1', [b.body.id])).rowCount, visible, `${role} ${shop === shopA ? 'A' : 'B'}`);
      assert.equal((await admin.query('SELECT 1 FROM crm.calendar_block_staff WHERE block_id = $1', [b.body.id])).rowCount, visible);
      await assert.rejects(admin.query("UPDATE crm.calendar_block SET memo = 'x' WHERE id = $1", [b.body.id]), { code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  }
});

test('지연 제약: 지정 차단에 담당자가 없거나 전체 차단에 담당자가 있으면 커밋 실패, 제거된 차단은 다시 못 바꾼다', async () => {
  const orphan = randomUUID();
  await admin.query('BEGIN');
  await admin.query(`INSERT INTO crm.calendar_block (id, shop_id, start_at, end_at, all_staff, created_source) VALUES ($1, $2, $3, $4, false, 'web_manual')`,
    [orphan, shopA, at('11', '10:00'), at('11', '11:00')]);
  await assert.rejects(admin.query('COMMIT'), (e) => e.constraint === 'calendar_block_targets');
  const everyone = randomUUID();
  await admin.query('BEGIN');
  await admin.query(`INSERT INTO crm.calendar_block (id, shop_id, start_at, end_at, all_staff, created_source) VALUES ($1, $2, $3, $4, true, 'web_manual')`,
    [everyone, shopA, at('11', '10:00'), at('11', '11:00')]);
  await admin.query('INSERT INTO crm.calendar_block_staff (shop_id, block_id, staff_id) VALUES ($1, $2, $3)', [shopA, everyone, staffA]);
  await assert.rejects(admin.query('COMMIT'), (e) => e.constraint === 'calendar_block_targets');
  await assert.rejects(admin.query(`INSERT INTO crm.calendar_block_staff (shop_id, block_id, staff_id)
    SELECT $1, id, $2 FROM crm.calendar_block WHERE shop_id = $3 LIMIT 1`, [shopA, staffOther, shopA]), (e) => e.code === '23503', '다른 매장 담당자 연결은 FK로 거부');

  const b = await block({ startAt: at('11', '12:00'), endAt: at('11', '13:00') });
  await removeBlock(b.body.id, 1);
  await assert.rejects(admin.query("UPDATE crm.calendar_block SET status = 'active' WHERE id = $1", [b.body.id]), (e) => e.constraint === 'calendar_block_removed_final');
});

// ── 두 연결의 커밋 순서(Q3). 다른 연결이 같은 매장 쓰기 잠금을 쥔 채 쓰고, API 요청이 잠금에서 기다린 뒤 결과를 본다. ──
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('crm.shop-write:' || $1::uuid::text, 0))";

async function holdLock(shop, write) {
  const race = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await race.connect();
  await race.query('BEGIN');
  const { rows: [{ pid }] } = await race.query('SELECT pg_backend_pid() AS pid');
  await race.query(LOCK, [shop]);
  if (write) await write(race);
  return { race, pid };
}

async function waitForLockWait(blockerPid) {
  for (let i = 0; i < 100; i++) {
    const { rows: [{ waiting }] } = await admin.query(
      `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND $1::int = ANY(pg_blocking_pids(pid))) AS waiting`, [blockerPid]);
    if (waiting) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('API 요청이 매장 쓰기 잠금에서 기다리지 않았다');
}

test('차단이 먼저 커밋되면 기다리던 예약은 그 차단을 보고 OVERLAP_BLOCK 경고와 함께 저장', async () => {
  const held = randomUUID();
  const { race, pid } = await holdLock(shopA, async (c) => {
    await c.query(`INSERT INTO crm.calendar_block (id, shop_id, start_at, end_at, all_staff, created_source) VALUES ($1, $2, $3, $4, true, 'web_manual')`,
      [held, shopA, at('12', '10:00'), at('12', '12:00')]);
  });
  try {
    const pending = book({ startAt: at('12', '11:00') });
    await waitForLockWait(pid);
    await race.query('COMMIT');
    const res = await pending;
    assert.deepEqual([res.status, blockedOf(res)], [201, [held]]);
  } finally {
    await race.query('ROLLBACK').catch(() => {});
    await race.end();
  }
});

test('예약이 먼저 커밋되면 기다리던 차단도 저장되고 예약에 겹침이 표시된다', async () => {
  const held = randomUUID();
  const { race, pid } = await holdLock(shopA, async (c) => {
    await c.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, staff_id, start_at, duration_min, created_source) VALUES ($1, $2, $3, $4, $5, 60, 'web_manual')`,
      [held, shopA, customerA, staffA, at('13', '10:00')]);
  });
  try {
    const pending = block({ startAt: at('13', '10:30'), endAt: at('13', '11:30') });
    await waitForLockWait(pid);
    await race.query('COMMIT');
    const res = await pending;
    assert.equal(res.status, 201);
    assert.deepEqual((await calendar('2027-02-13')).body.appointments.find((a) => a.id === held).blockedBy, [res.body.id]);
  } finally {
    await race.query('ROLLBACK').catch(() => {});
    await race.end();
  }
});

test('다른 매장의 쓰기 잠금은 기다리지 않는다', async () => {
  const { race } = await holdLock(shopA);
  try {
    const res = await Promise.race([
      call('POST', `${A}/calendar-blocks`, { cookie: ownerB, body: { startAt: at('15', '10:00'), endAt: at('15', '11:00'), allStaff: true, staffIds: [] } }),
      new Promise((r) => setTimeout(() => r({ status: 'timeout' }), 3000)),
    ]);
    assert.equal(res.status, 201);
  } finally {
    await race.query('ROLLBACK');
    await race.end();
  }
});

// ── ③ PATCH(설계 09 D2) ──
const patchBlock = (id, body, opts) => call('PATCH', `${A}/calendar-blocks/${id}`, { body, ...opts });

test('고치기: 시간을 옮기면 새 시간에 경고가 생기고 옛 시간은 풀린다, 같은 키 재생, 기존 예약은 그대로', async () => {
  const appt = await book({ startAt: at('16', '10:00') });
  const b = await block({ startAt: at('16', '10:30'), endAt: at('16', '11:00') });
  const key = randomUUID();
  const moved = await patchBlock(b.body.id, { version: 1, startAt: at('16', '14:00'), endAt: at('16', '15:00'), memo: ' 외출 ' }, { key });
  assert.equal(moved.status, 200);
  assert.deepEqual([moved.body.version, moved.body.startAt, moved.body.memo, moved.body.staffIds], [2, '2027-02-16T05:00:00.000Z', '외출', [staffA]]);
  const again = await patchBlock(b.body.id, { version: 1, startAt: at('16', '14:00'), endAt: at('16', '15:00'), memo: ' 외출 ' }, { key });
  assert.deepEqual([again.status, again.replayed, again.body], [200, 'true', moved.body]);
  assert.deepEqual(blockedOf(await book({ startAt: at('16', '14:30'), durationMin: 30 })), [b.body.id]);
  assert.deepEqual(blockedOf(await book({ startAt: at('16', '11:00') })), [], '옛 시간은 풀림');
  const day = (await calendar('2027-02-16')).body;
  const kept = day.appointments.find((a) => a.id === appt.body.id);
  assert.deepEqual([kept.version, kept.blockedBy], [1, []], '기존 예약 행은 그대로, 겹침만 사라짐');
});

test('대상 바꾸기: 지정 → 전체는 연결을 비우고, 전체 → 지정은 새 집합 — 대상만 바뀌어도 version은 한 번만 오른다', async () => {
  const b = await block({ startAt: at('17', '10:00'), endAt: at('17', '11:00') });
  const all = await patchBlock(b.body.id, { version: 1, allStaff: true, staffIds: [] });
  assert.deepEqual([all.status, all.body.allStaff, all.body.staffIds, all.body.version], [200, true, [], 2]);
  assert.equal((await admin.query('SELECT 1 FROM crm.calendar_block_staff WHERE block_id = $1', [b.body.id])).rowCount, 0);
  const two = await patchBlock(b.body.id, { version: 2, allStaff: false, staffIds: [staffB, staffA] });
  assert.deepEqual([two.body.allStaff, [...two.body.staffIds].sort(), two.body.version], [false, [staffA, staffB].sort(), 3]);
  const one = await patchBlock(b.body.id, { version: 3, staffIds: [staffB] });
  assert.deepEqual([one.body.staffIds, one.body.version], [[staffB], 4], '담당자 집합만 바꿔도 version +1');
  assert.deepEqual(blockedOf(await book({ startAt: at('17', '10:00') })), [], 'A는 풀림');
  assert.deepEqual(blockedOf(await book({ startAt: at('17', '10:00'), staffId: staffB })), [b.body.id]);
  const same = await patchBlock(b.body.id, { version: 4, staffIds: [staffB] });
  assert.deepEqual([same.status, same.body.version], [200, 4], '바뀐 게 없으면 version 그대로');
});

test('고치기 오류: 오래된 version 409, 제거 404, 합친 기간·대상 검사 422, 새로 붙는 숨긴 담당자 거부, 이미 붙은 숨긴 담당자는 유지', async () => {
  const hidden = randomUUID();
  await admin.query("INSERT INTO crm.staff (id, shop_id, name) VALUES ($1, $2, 'S-hide2')", [hidden, shopA]);
  const b = await block({ startAt: at('18', '10:00'), endAt: at('18', '11:00'), staffIds: [hidden] });
  await admin.query('UPDATE crm.staff SET active = false WHERE id = $1', [hidden]);
  const memoOnly = await patchBlock(b.body.id, { version: 1, memo: '메모만' });
  assert.deepEqual([memoOnly.status, memoOnly.body.staffIds], [200, [hidden]], '숨긴 기존 대상은 그대로');
  assert.equal((await patchBlock(b.body.id, { version: 2, staffIds: [hidden, staffA] })).status, 200, '남겨 둔 숨긴 대상 + 새 사용 중 담당자');

  const stale = await patchBlock(b.body.id, { version: 1, memo: 'x' });
  assert.deepEqual([stale.status, stale.body.details], [409, { currentVersion: 3 }]);
  const field = async (body) => (await patchBlock(b.body.id, { version: 3, ...body })).body.details.fields[0];
  assert.deepEqual(await field({ endAt: at('18', '09:00') }), { field: 'endAt', code: 'INVALID_PERIOD' }, '끝만 바꿔 시작보다 이르면');
  assert.deepEqual(await field({ allStaff: true, staffIds: [staffA] }), { field: 'staffIds', code: 'MUST_BE_EMPTY' });
  assert.deepEqual(await field({ staffIds: [] }), { field: 'staffIds', code: 'REQUIRED' });
  assert.deepEqual(await field({ staffIds: [staffOff] }), { field: 'staffIds', code: 'INACTIVE' }, '새로 붙는 숨긴 담당자');
  assert.deepEqual(await field({ staffIds: [staffOther] }), { field: 'staffIds', code: 'NOT_FOUND' });
  assert.deepEqual(await field({ status: 'removed' }), { field: 'status', code: 'UNKNOWN_FIELD' });
  assert.deepEqual((await patchBlock(b.body.id, { memo: 'x' })).body.details.fields[0], { field: 'version', code: 'REQUIRED' });

  const all = await block({ startAt: at('18', '12:00'), endAt: at('18', '13:00'), allStaff: true, staffIds: [] });
  assert.deepEqual(await (async () => (await patchBlock(all.body.id, { version: 1, allStaff: false })).body.details.fields[0])(),
    { field: 'staffIds', code: 'REQUIRED' }, '전체 → 지정인데 담당자 없음');

  await removeBlock(b.body.id, 3);
  const gone = await patchBlock(b.body.id, { version: 4, memo: 'x' });
  assert.deepEqual([gone.status, gone.body.code], [404, 'NOT_FOUND']);
  assert.equal((await call('PATCH', `${A}/calendar-blocks/${all.body.id}`, { cookie: ownerB, body: { version: 1, memo: 'x' } })).status, 404);
});

// 세션 주소(/api/calendar-blocks)만 있다(ADR-0009). 다른 매장 원장에게 남의 차단 id는 404.
const S = '/api/calendar-blocks';
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const appToken = (user, shop) => signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${user}:${shop}`, 600);
const blockCount = async () => (await admin.query('SELECT count(*)::int AS n FROM crm.calendar_block WHERE shop_id = $1', [shopA])).rows[0].n;

test('세션 주소: 쿠키·앱 Bearer 200, Accept: application/json은 지금 모양, 공통 Accept는 success·data·error, DELETE 204 빈 본문', async () => {
  const body = { startAt: at('22', '10:00'), endAt: at('22', '11:00'), allStaff: false, staffIds: [staffA], memo: null };
  const made = await call('POST', S, { body, accept: 'application/json' });
  assert.deepEqual([made.status, made.type, made.body.success, made.body.version], [201, 'application/json', undefined, 1]);
  const range = `${S}?from=2027-02-22&to=2027-02-22`;
  const viaApp = await call('GET', range, { cookie: null, bearer: appToken(userA, shopA) });
  assert.deepEqual([viaApp.status, viaApp.body], [200, { items: [made.body], nextCursor: null }]);

  const wrapped = await call('POST', S, { body: { ...body, startAt: at('22', '12:00'), endAt: at('22', '13:00') }, accept: ENVELOPE });
  assert.deepEqual([wrapped.status, wrapped.type, wrapped.body.success, wrapped.body.error], [201, ENVELOPE, true, null]);
  assert.deepEqual(Object.keys(wrapped.body.data), ['calendarBlock']);
  const page = await call('GET', range + '&limit=1', { accept: ENVELOPE });
  assert.deepEqual(page.body.data.calendarBlocks, [made.body]);
  const next = await call('GET', `${range}&limit=1&cursor=${page.body.data.nextCursor}`, { accept: ENVELOPE });
  assert.deepEqual(next.body.data, { calendarBlocks: [wrapped.body.data.calendarBlock], nextCursor: null });
  const edited = await call('PATCH', `${S}/${made.body.id}`, { body: { version: 1, memo: '합성 세션 수정' }, accept: ENVELOPE });
  assert.deepEqual([edited.status, edited.body.data.calendarBlock.version], [200, 2]);
  const stale = await call('PATCH', `${S}/${made.body.id}`, { body: { version: 1, memo: '늦은 수정' }, accept: ENVELOPE });
  assert.deepEqual([stale.status, stale.type, stale.body.success, stale.body.data, stale.body.error.code], [409, ENVELOPE, false, null, 'VERSION_CONFLICT']);
  const removed = await call('DELETE', `${S}/${made.body.id}?version=2`, { accept: ENVELOPE });
  assert.deepEqual([removed.status, removed.body], [204, null]);
  const gone = await call('DELETE', `${S}/${made.body.id}?version=3`, { accept: ENVELOPE });
  assert.deepEqual([gone.status, gone.body.success, gone.body.error.code], [404, false, 'NOT_FOUND']);
});

test('세션 주소: 미로그인 401, 다른 매장 원장은 A의 차단을 바꿀 수 없고 등록은 자기 매장에 들어간다', async () => {
  const unauth = await call('GET', `${S}?from=2027-02-23&to=2027-02-23`, { cookie: null, accept: ENVELOPE });
  assert.deepEqual([unauth.status, unauth.body.success, unauth.body.error.code], [401, false, 'UNAUTHENTICATED']);
  assert.equal((await call('POST', S, { cookie: null, body: {} })).status, 401);
  const mine = await block({ startAt: at('23', '10:00'), endAt: at('23', '11:00') });
  const before = await blockCount();
  const body = { startAt: at('23', '12:00'), endAt: at('23', '13:00'), allStaff: true, staffIds: [] };
  const theirs = await call('POST', S, { cookie: ownerB, body });
  const { rows: [owner] } = await admin.query('SELECT shop_id FROM crm.calendar_block WHERE id = $1', [theirs.body.id]);
  assert.deepEqual([theirs.status, owner.shop_id], [201, shopB], '다른 매장 원장의 등록은 그 원장의 매장에 들어간다');
  assert.equal((await call('PATCH', `${S}/${mine.body.id}`, { cookie: ownerB, body: { version: 1, memo: '남의 수정' } })).status, 404);
  assert.equal((await call('DELETE', `${S}/${mine.body.id}?version=1`, { cookie: ownerB })).status, 404);
  assert.equal(await blockCount(), before);
  const { rows: [row] } = await admin.query('SELECT status, version, memo FROM crm.calendar_block WHERE id = $1', [mine.body.id]);
  assert.deepEqual(row, { status: 'active', version: 1, memo: null });
});

test('옛 주소로 저장한 요청을 새 주소·같은 키로 재시도하면 재생, 같은 키·다른 본문은 422 — DELETE도 같다', async () => {
  const key = randomUUID();
  const body = { startAt: at('24', '10:00'), endAt: at('24', '11:00'), allStaff: true, staffIds: [], memo: null };
  const original = await call('POST', `${A}/calendar-blocks`, { body, key });
  const before = await blockCount();
  const replay = await call('POST', S, { cookie: null, bearer: appToken(userA, shopA), body, key });
  assert.deepEqual([replay.status, replay.replayed, replay.body], [201, 'true', original.body]);
  assert.equal(await blockCount(), before, '중복 생성 없음');
  const reused = await call('POST', S, { body: { ...body, memo: '다른 본문' }, key });
  assert.deepEqual([reused.status, reused.body.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
  const removeKey = randomUUID();
  assert.equal((await removeBlock(original.body.id, 1, { key: removeKey })).status, 204);
  const again = await call('DELETE', `${S}/${original.body.id}?version=1`, { key: removeKey });
  assert.deepEqual([again.status, again.replayed], [204, 'true']);
});

test('세션 주소의 깨진 JSON은 공통 Accept면 공통 오류 표현 — 파서 문구는 내보내지 않는다', async () => {
  for (const [method, path] of [['POST', S], ['PATCH', `${S}/${randomUUID()}`], ['POST', `${A}/calendar-blocks`]]) {
    const res = await fetch(base + path, {
      method, headers: { Cookie: ownerA, Accept: ENVELOPE, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: '합성 입력',
    });
    const error = await res.json();
    assert.deepEqual([res.status, error.success, error.data, error.error.code], [400, false, null, 'BAD_REQUEST'], path);
    assert.ok(!error.error.message.includes('합성 입력'));
  }
});

// M12-F3 출처(설계 22 D8): 차단 등록은 옛 주소(쿠키만)라 web_manual. 세션 주소 Bearer(app_manual)는 #175 뒤에 더한다.
test('출처: 쿠키로 등록한 차단은 web_manual', async () => {
  const made = await block({ startAt: at('26', '12:00'), endAt: at('26', '13:00'), allStaff: true, staffIds: [] });
  assert.equal(made.status, 201);
  const { rows: [row] } = await admin.query('SELECT created_source FROM crm.calendar_block WHERE shop_id = $1 AND id = $2', [shopA, made.body.id]);
  assert.equal(row.created_source, 'web_manual');
});
