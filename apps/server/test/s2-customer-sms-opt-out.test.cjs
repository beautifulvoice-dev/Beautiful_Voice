// BEA-227 ④ 고객 문자 수신 거부(rev.3.1 §4.1, 설계 D5·D9) — 실제 PostgreSQL + Nest 앱.
// 문자 취소·카드 무효·사전 안내 재생성은 주드(문자 엔진)·옵마(완료 카드) 함수가 채운다. 여기서는 같은 트랜잭션에서
// "언제·무엇이" 불리는지와, 하나라도 실패하면 수신 거부 저장까지 되돌아가는지를 확인한다. 합성 데이터만 쓴다.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after, beforeEach } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { CustomerController } = require('../dist/customers/customer.controller.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerNoteService } = require('../dist/customers/customer-notes.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'cd'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
let app;
let base;

/** 불린 함수 기록. fail에 이름을 넣으면 그 함수가 던진다. 같은 트랜잭션의 client로 불렸는지도 남긴다. */
const calls = [];
let fail = null;
const spy = Object.fromEntries(['cancelPendingSms', 'invalidateSmsCards', 'reissueApprovedPostVisit', 'resyncPreVisit'].map((name) => [name,
  async (client, shopId, customerId, reason) => {
    const { rows: [{ shop }] } = await client.query("SELECT current_setting('app.shop_id', true) AS shop");
    calls.push({ name, shopId, customerId, reason: reason ?? null, inShopTx: shop === shopId });
    if (fail === name) throw new Error('synthetic failure');
  }]));

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({
    controllers: [CustomerController],
    providers: [DatabaseService, CustomerService, CustomerNoteService, { provide: CustomerSmsSync, useValue: spy }],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

beforeEach(() => {
  calls.length = 0;
  fail = null;
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'customer_notes', 'customer', 'shop_settings', 'user_membership']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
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

async function call(method, path, { cookie = ownerA, body, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const C = `/api/shops/${shopA}/customers`;
const add = async (body) => (await call('POST', C, { body })).body;
const optOut = (id, body, opts) => call('PUT', `${C}/${id}/sms-opt-out`, { body, ...opts });
const names = () => calls.map((c) => c.name);

test('켜면 같은 저장 안에서 대기 문자 취소 → 문자 카드 무효, 끄면 사전 안내 다시 만들기', async () => {
  const c = await add({ name: '거부 합성', phone: '01000000201' });
  calls.length = 0;
  const on = await optOut(c.id, { version: 1, smsOptOut: true });
  assert.deepEqual([on.status, on.body.smsOptOut, on.body.version], [200, true, 2]);
  assert.deepEqual(calls, [
    { name: 'cancelPendingSms', shopId: shopA, customerId: c.id, reason: 'sms_opt_out', inShopTx: true },
    { name: 'invalidateSmsCards', shopId: shopA, customerId: c.id, reason: 'sms_opt_out', inShopTx: true },
  ]);

  calls.length = 0;
  const off = await optOut(c.id, { version: 2, smsOptOut: false });
  assert.deepEqual([off.status, off.body.smsOptOut, off.body.version], [200, false, 3]);
  assert.deepEqual(calls, [{ name: 'resyncPreVisit', shopId: shopA, customerId: c.id, reason: null, inShopTx: true }]);
});

test('같은 상태로 다시 요청하면 409 NO_CHANGE, 오래된 version은 409, 잘못된 값은 422 — 어느 경우도 함수가 불리지 않는다', async () => {
  const c = await add({ name: '거부 오류 합성' });
  calls.length = 0;
  const same = await optOut(c.id, { version: 1, smsOptOut: false });
  assert.deepEqual([same.status, same.body.code], [409, 'NO_CHANGE']);
  await optOut(c.id, { version: 1, smsOptOut: true });
  calls.length = 0;
  const stale = await optOut(c.id, { version: 1, smsOptOut: false });
  assert.deepEqual([stale.status, stale.body.code, stale.body.details], [409, 'VERSION_CONFLICT', { currentVersion: 2 }]);
  assert.equal((await optOut(c.id, { version: 2, smsOptOut: 'yes' })).status, 422);
  assert.equal((await optOut(c.id, { smsOptOut: false })).status, 422, 'version 필수');
  assert.deepEqual(calls, []);
});

test('문자 쪽 함수가 실패하면 수신 거부 저장까지 전부 되돌린다(거짓 상태를 남기지 않음)', async () => {
  const c = await add({ name: '되돌림 합성', phone: '01000000202' });
  fail = 'invalidateSmsCards';
  const res = await optOut(c.id, { version: 1, smsOptOut: true });
  assert.equal(res.status, 500);
  const now = (await call('GET', `${C}/${c.id}`)).body;
  assert.deepEqual([now.smsOptOut, now.version], [false, 1]);
});

test('번호를 바꾸면 취소 → 카드 무효 → 승인했지만 못 보낸 사후 문자의 [다시 보내기] 카드 → 사전 안내 다시 만들기(D9, §4.1-3 ②), 번호 외 칸만 바꾸면 불리지 않는다', async () => {
  const c = await add({ name: '번호변경 합성', phone: '01000000203' });
  calls.length = 0;
  await call('PATCH', `${C}/${c.id}`, { body: { version: 1, name: '번호변경 합성2', neighborhood: '합성동' } });
  assert.deepEqual(calls, [], '번호가 그대로면 문자 정리 없음');
  await call('PATCH', `${C}/${c.id}`, { body: { version: 2, phone: '010-0000-0203' } });
  assert.deepEqual(calls, [], '정규화하면 같은 번호');

  const moved = await call('PATCH', `${C}/${c.id}`, { body: { version: 2, phone: '01000000204' } });
  assert.equal(moved.status, 200);
  assert.deepEqual(names(), ['cancelPendingSms', 'invalidateSmsCards', 'reissueApprovedPostVisit', 'resyncPreVisit']);
  assert.ok(calls.every((x) => x.customerId === c.id && x.inShopTx));
  assert.deepEqual(calls.slice(0, 2).map((x) => x.reason), ['phone_changed', 'phone_changed']);
});

test('다른 매장·없는 고객은 404', async () => {
  const c = await add({ name: '격리거부 합성' });
  calls.length = 0;
  assert.equal((await call('PUT', `/api/shops/${shopB}/customers/${c.id}/sms-opt-out`, { cookie: ownerB, body: { version: 1, smsOptOut: true } })).status, 404);
  assert.equal((await optOut(randomUUID(), { version: 1, smsOptOut: true })).status, 404);
  assert.deepEqual(calls, []);
});
