// 고객 목록 줄의 지갑 요약(선불 잔액·대표 횟수권) — 실제 PostgreSQL + Nest 앱.
// 합성 데이터만 쓴다(절대 규칙 8). 다른 매장의 지갑이 섞이지 않는다(절대 규칙 5).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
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

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const SECRET = 'e8'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const [rich, empty, onlyOther, hidden, customerB] = Array.from({ length: 5 }, () => randomUUID());
const [passPrimary, passOther, passOnly, passHiddenPrimary] = Array.from({ length: 4 }, () => randomUUID());
const appointmentId = randomUUID();
let app;
let base;

const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);

async function list(query, { cookie = ownerA, envelope = true } = {}) {
  const res = await fetch(`${base}/api/customers?${query}`, { headers: { Accept: envelope ? ENVELOPE : 'application/json', Cookie: cookie } });
  return { status: res.status, body: await res.json() };
}
const summaryOf = (customers) => Object.fromEntries(customers.map((c) => [c.id, [c.prepaidBalance, c.primaryPass]]));

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic List Wallet A'), ($2, 'Synthetic List Wallet B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  // 숨긴 고객은 deactivated_at이 있어야 한다(CHECK active = (deactivated_at IS NULL)).
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, active, deactivated_at, created_source) VALUES
    ($1, $6, '지갑줄 합성 가', true, NULL, 'web_manual'), ($2, $6, '지갑줄 합성 나', true, NULL, 'web_manual'),
    ($3, $6, '지갑줄 합성 다', true, NULL, 'web_manual'), ($4, $6, '지갑줄 합성 라', false, now(), 'web_manual'),
    ($5, $7, '지갑줄 합성 B', true, NULL, 'web_manual')`, [rich, empty, onlyOther, hidden, customerB, shopA, shopB]);
  await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, status, created_source)
    VALUES ($1, $2, $3, now() - interval '2 days', 60, 'completed', 'web_manual')`, [appointmentId, shopA, rich]);
  // 숨긴(is_active false) 횟수권은 대표였어도 목록에 나오지 않는다. 대표 없이 일반 횟수권만 있으면 비운다.
  await admin.query(`INSERT INTO crm.customer_pass (id, shop_id, customer_id, name, is_primary, is_active) VALUES
    ($1, $5, $6, '합성 10회권', true, true), ($2, $5, $6, '합성 5회권', false, true),
    ($3, $5, $7, '합성 일반권', false, true), ($4, $5, $7, '합성 숨긴 대표권', true, false)`,
  [passPrimary, passOther, passOnly, passHiddenPrimary, shopA, rich, onlyOther]);
  const entry = (f) => admin.query(
    `INSERT INTO crm.wallet_entry (shop_id, customer_id, unit_type, pass_id, label, signed_delta, appointment_id, cycle_seq,
       reverses_entry_id, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [f.shop ?? shopA, f.customer ?? rich, f.unit, f.pass ?? null, f.label, f.delta, f.appointment ?? null,
      f.appointment ? 1 : null, f.reverses ?? null, f.deleted ? new Date() : null]);
  // 선불: 200,000 − 지움 표시 50,000(빠짐) − 차감 30,000 + 차감취소 30,000 − 결제취소 230,000 = −30,000(음수 그대로)
  await entry({ unit: 'amount', label: 'payment', delta: 200000 });
  await entry({ unit: 'amount', label: 'payment', delta: 50000, deleted: true });
  const { rows: [deduct] } = await entry({ unit: 'amount', label: 'deduct', delta: -30000, appointment: appointmentId });
  await entry({ unit: 'amount', label: 'deduct_cancel', delta: 30000, reverses: deduct.id });
  await entry({ unit: 'amount', label: 'payment_cancel', delta: -230000 });
  // 대표 횟수권 10 − 1 = 9. 다른 횟수권의 횟수는 섞이지 않는다.
  await entry({ unit: 'sessions', pass: passPrimary, label: 'payment', delta: 10 });
  await entry({ unit: 'sessions', pass: passPrimary, label: 'payment_cancel', delta: -1 });
  await entry({ unit: 'sessions', pass: passOther, label: 'payment', delta: 5 });
  await entry({ customer: onlyOther, unit: 'sessions', pass: passOnly, label: 'payment', delta: 3 });
  await entry({ customer: hidden, unit: 'amount', label: 'opening_balance', delta: 40000 });
  await entry({ shop: shopB, customer: customerB, unit: 'amount', label: 'payment', delta: 7000 });

  class TestModule {}
  Module({ controllers: [CustomerController], providers: [DatabaseService, CustomerService, CustomerNoteService, CustomerSmsSync] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['sms_messages', 'event_log', 'action_cards', 'wallet_entry', 'customer_pass', 'appointment', 'customer', 'shop_member']) {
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

test('줄마다 선불 잔액(지움 표시 빼고, 차감취소 반영, 음수 그대로)과 보이는 대표 횟수권의 남은 횟수', async () => {
  const res = await list(`q=${encodeURIComponent('지갑줄 합성')}&includeInactive=true`);
  assert.equal(res.status, 200);
  assert.deepEqual(summaryOf(res.body.data.customers), {
    [rich]: [-30000, { name: '합성 10회권', remainingSessions: 9 }],
    [empty]: [0, null],
    [onlyOther]: [0, null],
    [hidden]: [40000, null],
  });
});

test('옛 표현(Accept JSON)·쪽 나누기에서도 같은 값이 온다', async () => {
  const legacy = await list(`q=${encodeURIComponent('지갑줄 합성 가')}`, { envelope: false });
  assert.deepEqual(summaryOf(legacy.body.items), { [rich]: [-30000, { name: '합성 10회권', remainingSessions: 9 }] });
  const seen = {};
  let cursor = null;
  do {
    const page = await list(`limit=1&includeInactive=true${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(page.status, 200);
    Object.assign(seen, summaryOf(page.body.data.customers));
    cursor = page.body.data.nextCursor;
  } while (cursor);
  assert.deepEqual(Object.keys(seen).sort(), [rich, empty, onlyOther, hidden].sort());
  assert.deepEqual(seen[rich], [-30000, { name: '합성 10회권', remainingSessions: 9 }]);
});

test('다른 매장: B 원장 목록에는 B 고객과 B 지갑만', async () => {
  const res = await list(`q=${encodeURIComponent('지갑줄 합성')}`, { cookie: ownerB });
  assert.deepEqual(summaryOf(res.body.data.customers), { [customerB]: [7000, null] });
});
