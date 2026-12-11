// 고객에 딸린 예정 예약 목록(GET /api/customers/{customerId}/appointments?when=upcoming, 정본 M6-R9·ST-M6-18).
// 고객을 숨길 때 확인 창이 "예정 예약 N건이 남아 있습니다"를 보이려고 읽는다. 실제 PostgreSQL + Nest 앱.
// 수용 기준: 상태 예정이고 시작이 지금 이후인 이 고객의 예약만 / 시작·id 오름차순·커서 / 다른 매장 고객은 404 /
// when이 없거나 다른 값이면 422 / 응답은 늘 { success, data: { appointments, nextCursor }, error }.
// 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { CustomerAppointmentController } = require('../dist/appointments-m1/customer-appointment.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'd1'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [CustomerAppointmentController], providers: [DatabaseService, AppointmentM1Service] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['appointment', 'customer', 'shop_member']) {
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

async function get(path, cookie = ownerA) {
  const res = await fetch(base + path, { headers: { Cookie: cookie } });
  return { status: res.status, body: await res.json() };
}

async function customer(shopId, name) {
  const { rows: [row] } = await admin.query(
    "INSERT INTO crm.customer (shop_id, name, created_source) VALUES ($1, $2, 'web_manual') RETURNING id", [shopId, name]);
  return row.id;
}

/** 지금에서 hours시간 뒤(음수면 전)에 시작하는 예약. 서로 겹치지 않게 시각을 벌려 둔다. */
async function book(shopId, customerId, hours, status = 'scheduled') {
  const { rows: [row] } = await admin.query(
    `INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, status, created_source)
     VALUES ($1, $2, now() + $3 * interval '1 minute', 30, $4, 'web_manual') RETURNING id`,
    [shopId, customerId, Math.round(hours * 60), status]);
  return row.id;
}

const path = (id, query = 'when=upcoming') => `/api/customers/${id}/appointments?${query}`;

test('예정이고 시작이 지금 이후인 이 고객의 예약만, 시작 순으로', async () => {
  const me = await customer(shopA, '예정 합성');
  const other = await customer(shopA, '다른 합성');
  const later = await book(shopA, me, 72);
  const sooner = await book(shopA, me, 24);
  await book(shopA, me, -24); // 지난 예약
  await book(shopA, me, -0.25); // 이미 시작한 예약
  await book(shopA, me, 48, 'cancelled');
  await book(shopA, me, 96, 'no_show');
  await book(shopA, other, 30); // 다른 고객

  const res = await get(path(me));
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.error, null);
  assert.deepEqual(res.body.data.appointments.map((a) => a.id), [sooner, later]);
  assert.equal(res.body.data.nextCursor, null);
  const [first] = res.body.data.appointments;
  assert.equal(first.customerId, me);
  assert.equal(first.status, 'scheduled');
  assert.equal(first.customerName, '예정 합성');
});

test('예정 예약이 없으면 빈 목록', async () => {
  const me = await customer(shopA, '빈 합성');
  await book(shopA, me, -48);
  const res = await get(path(me));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { appointments: [], nextCursor: null });
});

test('limit과 커서로 이어 읽는다', async () => {
  const me = await customer(shopA, '페이지 합성');
  const ids = [];
  for (const h of [10, 20, 30]) ids.push(await book(shopA, me, h));
  const page1 = await get(path(me, 'when=upcoming&limit=2'));
  assert.deepEqual(page1.body.data.appointments.map((a) => a.id), ids.slice(0, 2));
  assert.equal(typeof page1.body.data.nextCursor, 'string');
  const page2 = await get(path(me, `when=upcoming&limit=2&cursor=${page1.body.data.nextCursor}`));
  assert.deepEqual(page2.body.data.appointments.map((a) => a.id), ids.slice(2));
  assert.equal(page2.body.data.nextCursor, null);
});

test('다른 매장 고객·없는 id·uuid 아닌 id는 404 NOT_FOUND (매장 격리)', async () => {
  const theirs = await customer(shopB, '남의 합성');
  await book(shopB, theirs, 24);
  for (const id of [theirs, randomUUID(), 'not-a-uuid']) {
    const res = await get(path(id));
    assert.equal(res.status, 404, id);
    assert.deepEqual([res.body.success, res.body.data, res.body.error.code], [false, null, 'NOT_FOUND']);
  }
  assert.equal((await get(path(theirs), ownerB)).body.data.appointments.length, 1, '자기 매장에서는 읽힌다');
});

test('when이 없거나 upcoming이 아니면 422 VALIDATION_FAILED', async () => {
  const me = await customer(shopA, '검사 합성');
  for (const [query, code] of [['', 'REQUIRED'], ['when=past', 'INVALID_VALUE'], ['when=upcoming&when=upcoming', 'INVALID_VALUE']]) {
    const res = await get(path(me, query));
    assert.equal(res.status, 422, query);
    assert.equal(res.body.error.code, 'VALIDATION_FAILED');
    assert.deepEqual(res.body.error.details.fields, [{ field: 'when', code }]);
  }
});

test('로그인 없으면 401', async () => {
  const me = await customer(shopA, '인증 합성');
  const res = await fetch(base + path(me));
  assert.equal(res.status, 401);
});
