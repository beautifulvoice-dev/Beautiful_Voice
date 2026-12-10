// 완료 카드 /api/actions 7개 경로의 공통 응답(success·data·error) — 실제 PostgreSQL + Nest 앱.
// Accept에 공통 미디어 타입이 있을 때만 감싸고, 없으면 지금 모양 그대로다(앱·기존 소비자 보호). 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { CompletionReadController } = require('../dist/actions/completion-read.controller.js');
const { CompletionDismissController } = require('../dist/actions/completion-dismiss.controller.js');
const { CompletionResolveController } = require('../dist/actions/completion-resolve.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');
const { signCookie } = require('../dist/owner-session.js');

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const SECRET = 'e7'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB, menu] = Array.from({ length: 5 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic Actions A'), ($2, 'Synthetic Actions B')", [shopA, shopB]);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [[shopA, shopB]]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shopA]);
  class TestModule {}
  Module({
    controllers: [CompletionReadController, CompletionDismissController, CompletionResolveController],
    providers: [DatabaseService, AppointmentM1Service, CustomerService, CustomerSmsSync, WalletService],
  })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    const tables = ['completion_batch_items', 'completion_batches', 'sms_messages', 'action_logs', 'action_cards', 'wallet_entry', 'customer_pass', 'appointment_m1',
      'customer', 'menu', 'sms_templates', 'shop_settings', 'idempotency_key', 'user_membership'];
    for (const table of tables) await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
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

async function call(method, path, { cookie = ownerA, body, raw, key = randomUUID(), envelope = true } = {}) {
  const headers = { Accept: envelope ? ENVELOPE : 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    type: res.headers.get('content-type')?.split(';')[0],
    vary: res.headers.get('vary'),
    replayed: res.headers.get('idempotent-replayed'),
  };
}

async function card() {
  const [customerId, appointmentId, cardId] = [randomUUID(), randomUUID(), randomUUID()];
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, 'Synthetic', 'web_manual')", [customerId, shopA]);
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - interval '56 min', 60, 'web_manual')`, [appointmentId, shopA, customerId, menu]);
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shopA, customerId, appointmentId, { instrument: 'skipped', quantity: 0 }]);
  return cardId;
}

const approve = (cardVersion = 1) => ({ action: 'approve', completionStep: 'all', cardVersion, customerVersion: 1 });

function assertEnvelope(res, status) {
  assert.equal(res.status, status);
  assert.equal(res.type, ENVELOPE);
  assert.match(res.vary, /Accept/i);
  assert.equal(res.body.success, true);
  assert.equal(res.body.error, null);
  return res.body.data;
}

function assertEnvelopeError(res, status, code) {
  assert.equal(res.status, status);
  assert.equal(res.type, ENVELOPE);
  assert.deepEqual([res.body.success, res.body.data, res.body.error.code], [false, null, code]);
}

// 공통 표현으로 쓰고, 같은 키를 일반 JSON으로 다시 보내면 저장된 결과(= 공통 표현의 data)가 감싸지 않고 재생된다.
async function writeBoth(path, body) {
  const key = randomUUID();
  const wrapped = await call('POST', path, { body, key });
  const data = assertEnvelope(wrapped, 200);
  const plain = await call('POST', path, { body, key, envelope: false });
  assert.equal(plain.status, 200);
  assert.equal(plain.type, 'application/json');
  assert.equal(plain.replayed, 'true');
  assert.deepEqual(plain.body, data);
  const again = await call('POST', path, { body, key });
  assert.equal(again.replayed, 'true');
  assert.deepEqual(again.body, wrapped.body);
  return data;
}

test('목록: 공통 표현은 data.actions·nextCursor, 일반 JSON은 지금 모양(items), 보류 목록도 같은 이름', async () => {
  const cardId = await card();
  const wrapped = await call('GET', '/api/actions?status=pending&limit=100');
  const data = assertEnvelope(wrapped, 200);
  assert.deepEqual(Object.keys(data), ['actions', 'nextCursor']);
  assert.ok(data.actions.some(({ id }) => id === cardId));
  const plain = await call('GET', '/api/actions?status=pending&limit=100', { envelope: false });
  assert.equal(plain.type, 'application/json');
  assert.deepEqual(plain.body, { items: data.actions, nextCursor: data.nextCursor });
  assert.deepEqual(assertEnvelope(await call('GET', '/api/actions?status=dismissed'), 200), { actions: [], nextCursor: null });
  assertEnvelopeError(await call('GET', '/api/actions?cursor=broken'), 400, 'INVALID_CURSOR');
  assert.equal((await call('GET', '/api/actions?cursor=broken', { envelope: false })).body.code, 'INVALID_CURSOR');
});

test('로그인 없음 401, 다른 매장 카드 404는 두 표현 모두 같은 코드', async () => {
  const cardId = await card();
  assertEnvelopeError(await call('GET', '/api/actions', { cookie: null }), 401, 'UNAUTHENTICATED');
  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/resolve`, { cookie: null, body: approve() }), 401, 'UNAUTHENTICATED');
  const plain401 = await call('POST', `/api/actions/${cardId}/dismiss`, { cookie: null, body: { mode: 'soft', cardVersion: 1 }, envelope: false });
  assert.deepEqual([plain401.status, plain401.body.code, plain401.body.success], [401, 'UNAUTHENTICATED', undefined]);

  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/preview`, { cookie: ownerB, body: { cardVersion: 1, customerVersion: 1 } }), 404, 'NOT_FOUND');
  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/resolve`, { cookie: ownerB, body: approve() }), 404, 'NOT_FOUND');
  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/dismiss`, { cookie: ownerB, body: { mode: 'soft', cardVersion: 1 } }), 404, 'NOT_FOUND');
  const plain404 = await call('POST', `/api/actions/${cardId}/preview`, { cookie: ownerB, body: { cardVersion: 1, customerVersion: 1 }, envelope: false });
  assert.deepEqual([plain404.status, plain404.body.code], [404, 'NOT_FOUND']);
  assert.ok(!assertEnvelope(await call('GET', '/api/actions', { cookie: ownerB }), 200).actions.some(({ id }) => id === cardId));
});

test('미리 보기·단건 승인: 본문 그대로 data, 버전 충돌 409·키 없음 400은 error.code', async () => {
  const cardId = await card();
  const preview = { cardVersion: 1, customerVersion: 1 };
  const data = assertEnvelope(await call('POST', `/api/actions/${cardId}/preview`, { body: preview, key: null }), 200);
  assert.deepEqual((await call('POST', `/api/actions/${cardId}/preview`, { body: preview, key: null, envelope: false })).body, data);

  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/resolve`, { body: approve(9) }), 409, 'VERSION_CONFLICT');
  assert.equal((await call('POST', `/api/actions/${cardId}/resolve`, { body: approve(9), envelope: false })).body.code, 'VERSION_CONFLICT');
  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/resolve`, { body: approve(), key: null }), 400, 'INVALID_IDEMPOTENCY_KEY');
  const resolved = await writeBoth(`/api/actions/${cardId}/resolve`, approve());
  assert.ok(['resolved', 'failed', 'needs_input'].includes(resolved.outcome), resolved.outcome);
});

test('일괄 승인: 실행 요약을 그대로 data로, 같은 키 재생', async () => {
  await card();
  const data = await writeBoth('/api/actions/resolve-batch', { mode: 'all_ready', dateScope: 'any' });
  assert.ok(data.batchId && data.skippedCounts);
});

test('치우기·실행 취소·다시 열기: 본문 그대로 data, 이미 치운 카드는 409 error.code', async () => {
  const cardId = await card();
  const dismissing = await writeBoth(`/api/actions/${cardId}/dismiss`, { mode: 'soft', cardVersion: 1 });
  assert.equal(dismissing.status, 'dismissing');
  assert.deepEqual(await writeBoth(`/api/actions/${cardId}/undismiss`, { cardVersion: 2 }), { status: 'pending', cardVersion: 3 });
  assertEnvelopeError(await call('POST', `/api/actions/${cardId}/undismiss`, { body: { cardVersion: 3 } }), 409, 'INVALID_TRANSITION');

  await call('POST', `/api/actions/${cardId}/dismiss`, { body: { mode: 'soft', cardVersion: 3 } });
  await admin.query('BEGIN');
  await admin.query("SET LOCAL session_replication_role = 'replica'");
  await admin.query("UPDATE crm.action_cards SET undo_until = now() - interval '1 second' WHERE id = $1", [cardId]);
  await admin.query('COMMIT');
  const reopened = await writeBoth(`/api/actions/${cardId}/reopen`, { cardVersion: 4 });
  assert.deepEqual([reopened.id, reopened.kind], [cardId, 'completion_cycle']);
});

test('깨진 JSON 400도 공통 표현을 고르면 error.code로, 아니면 지금 모양', async () => {
  const cardId = await card();
  for (const path of [`/api/actions/${cardId}/resolve`, `/api/actions/${cardId}/dismiss`, '/api/actions/resolve-batch']) {
    assertEnvelopeError(await call('POST', path, { raw: '{"broken"' }), 400, 'BAD_REQUEST');
    const plain = await call('POST', path, { raw: '{"broken"', envelope: false });
    assert.deepEqual([plain.status, plain.body.code, plain.body.success], [400, 'BAD_REQUEST', undefined], path);
  }
});
