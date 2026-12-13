// 번호 합치기 주소(POST /api/customers/{customerId}/merges, 정본 M6-R10·ST-M6-19). 실제 PostgreSQL + Nest 앱.
// 수용 기준: 합치면 표 6개가 옮겨지고 늘 공통 응답 / 같은 키로 다시 보내면 재생 / version이 다르면 409, 아무것도 안 옮김 /
// 홈 고르기 카드로 합치면 카드는 해결, 원래 완료 카드는 남는 고객으로 옮겨져 대기 / 카드가 생긴 뒤 고객이 바뀌었으면
// 카드는 failed(target_changed)로 닫히고 409 TARGET_CHANGED / 옮긴 앞으로 예약의 사전 안내는 남는 고객 번호로 다시 맞춤 /
// 다른 매장 404, 잘못된 본문 422. 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { CustomerMergeController } = require('../dist/customers/customer-merge.controller.js');
const { CustomerMergeService } = require('../dist/customers/customer-merge.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'd2'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const TABLES = ['sms_messages', 'action_cards', 'wallet_entry', 'customer_pass', 'customer_notes', 'appointment', 'customer', 'shop_member'];
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [CustomerMergeController], providers: [DatabaseService, CustomerMergeService, CustomerService, CustomerSmsSync] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of TABLES) await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    await admin.query('DELETE FROM crm.idempotency_key WHERE shop_id IN ($1, $2)', [shopA, shopB]).catch(() => {});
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
async function post(customerId, body, { key = randomUUID(), cookie = cookieOf(userA, shopA) } = {}) {
  const res = await fetch(`${base}/api/customers/${customerId}/merges`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), replayed: res.headers.get('idempotent-replayed') };
}

let seq = 0;
async function customer(shopId, { phone = null } = {}) {
  const { rows: [row] } = await admin.query(
    "INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, $2, $3, 'web_manual') RETURNING id, version",
    [shopId, `합성 고객 ${++seq}`, phone]);
  return row;
}
async function appointment(shopId, customerId, { future = false } = {}) {
  const { rows: [row] } = await admin.query(
    `INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, status, created_source)
     VALUES ($1, $2, date_trunc('hour', now()) + CASE WHEN $3 THEN interval '3 days' ELSE interval '-1 day' END, 60,
             CASE WHEN $3 THEN 'scheduled' ELSE 'completed' END, 'web_manual') RETURNING id`, [shopId, customerId, future]);
  return row.id;
}
/** 완료 카드 + 거기서 번호가 부딪혀 생긴 홈 고르기 카드(completion-resolve가 만드는 모양). */
async function choiceCard(shopId, from, to) {
  const appointmentId = await appointment(shopId, from);
  const { rows: [source] } = await admin.query(
    `INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
     VALUES ($1, $2, $3, 1, now(), $4) RETURNING id`, [shopId, from, appointmentId, { instrument: 'prepaid', quantity: 50000 }]);
  const { rows: [choice] } = await admin.query(
    `INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at,
       source_action_card_id, follow_up_reason, conflicting_customer_id)
     VALUES ($1, $2, $3, 1, 1, 'choice', now(), $4, 'merge_customers', $5) RETURNING id`, [shopId, from, appointmentId, source.id, to]);
  return { sourceId: source.id, choiceId: choice.id };
}
const owner = async (table, id) => (await admin.query(`SELECT customer_id FROM crm.${table} WHERE id = $1`, [id])).rows[0].customer_id;
const card = async (id) => (await admin.query('SELECT customer_id, status, failure_reason FROM crm.action_cards WHERE id = $1', [id])).rows[0];
const failure = (res) => [res.status, res.body.success, res.body.data, res.body.error?.code];

test('합치면 옮기고 남는 고객을 돌려준다 — 늘 공통 응답, 같은 키는 재생', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008001' });
  const done = await appointment(shopA, from.id);
  await admin.query("INSERT INTO crm.customer_notes (shop_id, customer_id, content, created_source) VALUES ($1, $2, '합성 기록', 'web_manual')", [shopA, from.id]);
  const key = randomUUID();
  const body = { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: to.version };

  const res = await post(to.id, body, { key });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.error, null);
  assert.equal(res.body.data.customer.id, to.id);
  assert.equal(res.body.data.customer.phone, '01000008001');
  assert.ok(res.body.data.customer.version > to.version);
  assert.deepEqual(res.body.data.moved, { appointments: 1, notes: 1, walletEntries: 0, passes: 0, smsMessages: 0, cards: 0 });
  assert.equal(await owner('appointment', done), to.id);
  assert.equal((await admin.query('SELECT active FROM crm.customer WHERE id = $1', [from.id])).rows[0].active, false);

  const again = await post(to.id, body, { key });
  assert.deepEqual([again.status, again.replayed, again.body], [200, 'true', res.body]);
  const { rows: [log] } = await admin.query("SELECT count(*)::int AS n FROM crm.event_log WHERE shop_id = $1 AND event_type = 'customer_merge' AND trace_id = $2", [shopA, to.id]);
  assert.equal(log.n, 1);
});

test('옮긴 앞으로 예약의 사전 안내는 남는 고객 번호로 다시 맞춘다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008002' });
  const future = await appointment(shopA, from.id, { future: true });
  const res = await post(to.id, { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: to.version });
  assert.equal(res.status, 200);
  const { rows } = await admin.query(
    "SELECT customer_id, recipient_phone FROM crm.sms_messages WHERE appointment_id = $1 AND kind = 'pre_visit_auto' AND status <> 'cancelled'", [future]);
  assert.deepEqual(rows, [{ customer_id: to.id, recipient_phone: '01000008002' }]);
});

test('version이 지금과 다르면 409 VERSION_CONFLICT, 아무것도 옮기지 않는다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008003' });
  const done = await appointment(shopA, from.id);
  const res = await post(to.id, { fromCustomerId: from.id, fromCustomerVersion: from.version + 1, customerVersion: to.version });
  assert.deepEqual(failure(res), [409, false, null, 'VERSION_CONFLICT']);
  assert.deepEqual(res.body.error.details, { fromCustomerVersion: from.version, customerVersion: to.version });
  assert.equal(await owner('appointment', done), from.id);
});

test('홈 고르기 카드로 합치면 카드는 해결되고, 원래 완료 카드는 남는 고객으로 옮겨져 대기로 남는다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008004' });
  const { sourceId, choiceId } = await choiceCard(shopA, from.id, to.id);
  const res = await post(to.id, { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: to.version, actionCardId: choiceId });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.moved.cards, 2);
  assert.deepEqual(await card(choiceId), { customer_id: to.id, status: 'resolved', failure_reason: null });
  assert.deepEqual(await card(sourceId), { customer_id: to.id, status: 'pending', failure_reason: null });
});

test('고객 화면에서(카드 없이) 합쳐도 두 고객 사이의 대기 중 고르기 카드는 해결된다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008010' });
  const { choiceId } = await choiceCard(shopA, from.id, to.id);
  const res = await post(to.id, { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: to.version });
  assert.equal(res.status, 200);
  assert.deepEqual(await card(choiceId), { customer_id: to.id, status: 'resolved', failure_reason: null });
});

test('카드가 생긴 뒤 고객이 바뀌었으면 카드를 failed(target_changed)로 닫고 409 TARGET_CHANGED', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008005' });
  const { choiceId } = await choiceCard(shopA, from.id, to.id);
  const { rows: [changed] } = await admin.query("UPDATE crm.customer SET name = '합성 바뀐 이름' WHERE id = $1 RETURNING version", [to.id]);
  const res = await post(to.id, { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: changed.version, actionCardId: choiceId });
  assert.deepEqual(failure(res), [409, false, null, 'TARGET_CHANGED']);
  assert.deepEqual(await card(choiceId), { customer_id: from.id, status: 'failed', failure_reason: 'target_changed' });
  assert.equal((await admin.query('SELECT active FROM crm.customer WHERE id = $1', [from.id])).rows[0].active, true);
});

test('다른 고객 사이의 카드·이미 닫힌 카드는 409 INVALID_TRANSITION, 없는 카드는 404', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000008006' });
  const other = await customer(shopA, { phone: '01000008007' });
  const { choiceId } = await choiceCard(shopA, from.id, other.id);
  const body = { fromCustomerId: from.id, fromCustomerVersion: from.version, customerVersion: to.version };
  assert.deepEqual(failure(await post(to.id, { ...body, actionCardId: choiceId })), [409, false, null, 'INVALID_TRANSITION']);
  assert.deepEqual(failure(await post(to.id, { ...body, actionCardId: randomUUID() })), [404, false, null, 'NOT_FOUND']);
});

test('다른 매장 고객은 404, 잘못된 본문·같은 고객은 422', async () => {
  const mine = await customer(shopA, { phone: '01000008008' });
  const theirs = await customer(shopB);
  const ok = { fromCustomerId: theirs.id, fromCustomerVersion: theirs.version, customerVersion: mine.version };
  assert.deepEqual(failure(await post(mine.id, ok)), [404, false, null, 'NOT_FOUND']);
  assert.deepEqual(failure(await post(randomUUID(), { ...ok, fromCustomerId: mine.id })), [404, false, null, 'NOT_FOUND']);
  assert.deepEqual(failure(await post('not-a-uuid', ok)), [404, false, null, 'NOT_FOUND']);
  const bad = await post(mine.id, { fromCustomerId: 'x', customerVersion: 0, extra: 1 });
  assert.deepEqual(failure(bad), [422, false, null, 'VALIDATION_FAILED']);
  assert.deepEqual(bad.body.error.details.fields.map((f) => `${f.field}:${f.code}`).sort(),
    ['customerVersion:INVALID_VALUE', 'extra:NOT_ALLOWED', 'fromCustomerId:INVALID_VALUE', 'fromCustomerVersion:REQUIRED']);
  const same = await post(mine.id, { fromCustomerId: mine.id, fromCustomerVersion: mine.version, customerVersion: mine.version });
  assert.deepEqual(same.body.error.details.fields, [{ field: 'fromCustomerId', code: 'SAME_CUSTOMER' }]);
});
