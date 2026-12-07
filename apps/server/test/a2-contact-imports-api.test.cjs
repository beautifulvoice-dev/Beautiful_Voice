// A2 폰 연락처 가져오기 API(contact-imports.openapi.yaml, 정본 M01 1-1). 합성 데이터만 — 번호는 0000 자리, 이름은 가명.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { useImportBodyLimit } = require('../dist/common/import-body-limit.js');
const { ContactImportController } = require('../dist/contact-imports/contact-import.controller.js');
const { ContactImportService } = require('../dist/contact-imports/contact-import.service.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = 'ab'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);
let app;
let base;

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A2 A'), ($2, 'Synthetic A2 B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [ContactImportController], providers: [DatabaseService, ContactImportService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  useImportBodyLimit(app);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'customer', 'shop_settings', 'user_membership']) {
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

async function send(body, { cookie = ownerA, bearer, key = randomUUID(), raw } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie && !bearer) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}/api/contact-imports`, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') };
}
const customers = async (shop = shopA) =>
  (await admin.query('SELECT name, phone, created_source FROM crm.customer WHERE shop_id = $1 ORDER BY phone', [shop])).rows;
const failure = (res, status, code) => {
  assert.equal(res.status, status);
  assert.deepEqual(Object.keys(res.body), ['success', 'data', 'error']);
  assert.equal(res.body.success, false);
  assert.equal(res.body.data, null);
  assert.equal(res.body.error.code, code);
};

test('고른 연락처만 고객이 되고, 출처는 onboarding이다 (ST-M1-16·23)', async () => {
  const res = await send({ contacts: [
    { name: ' 김 하늘 ', phone: '010-0000-1001' },
    { name: '이바다', phone: '+82 10-0000-1002' },
  ] });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    success: true,
    data: { contactImport: {
      totals: { contacts: 2, created: 2, skipped: 0, errors: 0 },
      rows: [{ index: 0, status: 'created', issue: null }, { index: 1, status: 'created', issue: null }],
    } },
    error: null,
  });
  assert.deepEqual(await customers(), [
    { name: '김 하늘', phone: '01000001001', created_source: 'onboarding' },
    { name: '이바다', phone: '01000001002', created_source: 'onboarding' },
  ]);
});

test('같은 키·같은 본문 재전송은 처음 결과 그대로, 새 키로 다시 보내면 모두 PHONE_EXISTS — 두 번 생기지 않는다', async () => {
  const body = { contacts: [{ name: '박구름', phone: '010-0000-2001' }] };
  const key = randomUUID();
  const first = await send(body, { key });
  const again = await send(body, { key });
  assert.equal(again.status, 201);
  assert.equal(again.replayed, 'true');
  assert.deepEqual(again.body, first.body);
  const fresh = await send(body);
  assert.deepEqual(fresh.body.data.contactImport.rows, [{ index: 0, status: 'skipped', issue: { code: 'PHONE_EXISTS', relatedIndex: null } }]);
  assert.equal((await customers()).filter((c) => c.phone === '01000002001').length, 1);
  failure(await send({ contacts: [{ name: '박구름', phone: '010-0000-2002' }] }, { key }), 422, 'IDEMPOTENCY_KEY_REUSED');
});

test('숨김 고객의 번호도 건너뛰고 덮어쓰지 않는다 (AC-1-1-1)', async () => {
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, active, deactivated_at, created_source) VALUES ($1, '숨긴 손님', '01000003001', false, now(), 'web_manual')", [shopA]);
  const res = await send({ contacts: [{ name: '새 이름', phone: '010-0000-3001' }] });
  assert.equal(res.body.data.contactImport.rows[0].issue.code, 'PHONE_EXISTS');
  const { rows: [row] } = await admin.query("SELECT name, active FROM crm.customer WHERE shop_id = $1 AND phone = '01000003001'", [shopA]);
  assert.deepEqual(row, { name: '숨긴 손님', active: false });
});

test('이름에 NUL 문자가 섞인 줄이 있어도 요청 전체가 롤백되지 않는다 — NUL은 지우고, NUL뿐인 이름은 그 줄만 오류', async () => {
  const res = await send({ contacts: [
    { name: '나\u0000래', phone: '010-0000-8001' },
    { name: '\u0000', phone: '010-0000-8002' },
    { name: '나무', phone: '010-0000-8003' },
  ] });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data.contactImport.rows.map((r) => [r.status, r.issue?.code ?? null]), [
    ['created', null], ['error', 'NAME_REQUIRED'], ['created', null],
  ]);
  assert.deepEqual((await customers()).filter((c) => c.phone?.startsWith('0100000800')).map((c) => [c.name, c.phone]), [
    ['나래', '01000008001'], ['나무', '01000008003'],
  ]);
});

test('줄마다 결과: 반복 번호·번호 없음·잘못된 번호·빈 이름·유선번호가 섞여도 넣을 수 있는 줄은 들어간다', async () => {
  const res = await send({ contacts: [
    { name: '최별', phone: '010-0000-4001' },
    { name: '최별 두번째', phone: '01000004001' },
    { name: '정달', phone: null },
    { name: '한솔', phone: '1588-0000' },
    { name: '  ', phone: '010-0000-4005' },
    { name: '가게 손님', phone: '02-000-4006' },
  ] });
  assert.equal(res.status, 201);
  const { totals, rows } = res.body.data.contactImport;
  assert.deepEqual(rows.map((r) => [r.status, r.issue?.code ?? null, r.issue?.relatedIndex ?? null]), [
    ['created', null, null],
    ['skipped', 'PHONE_REPEATED', 0],
    ['skipped', 'PHONE_MISSING', null],
    ['error', 'PHONE_INVALID', null],
    ['error', 'NAME_REQUIRED', null],
    ['created', 'LANDLINE', null],
  ]);
  assert.deepEqual(totals, { contacts: 6, created: 2, skipped: 2, errors: 2 });
  const phones = (await customers()).map((c) => c.phone);
  assert.ok(phones.includes('01000004001') && phones.includes('020004006'));
  assert.ok(!phones.includes('01000004005'));
});

test('응답에 이름·번호를 다시 넣지 않는다', async () => {
  const res = await send({ contacts: [{ name: '비밀 이름', phone: '010-0000-5001' }] });
  const text = JSON.stringify(res.body);
  assert.ok(!text.includes('비밀 이름') && !text.includes('0000-5001') && !text.includes('01000005001'));
});

test('다른 매장 세션으로 보낸 연락처는 그 매장에만 들어간다 — A의 번호가 있어도 B에서는 새 고객', async () => {
  const res = await send({ contacts: [{ name: '김하늘', phone: '010-0000-1001' }] }, { cookie: ownerB });
  assert.equal(res.body.data.contactImport.rows[0].status, 'created');
  assert.deepEqual((await customers(shopB)).map((c) => c.phone), ['01000001001']);
  assert.equal((await customers()).filter((c) => c.phone === '01000001001').length, 1);
});

test('원장 앱 Bearer도 쿠키와 같게 동작한다', async () => {
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const res = await send({ contacts: [{ name: '앱 손님', phone: '010-0000-6001' }] }, { bearer });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.contactImport.totals.created, 1);
});

test('실패도 늘 공통 응답이다: 401·400(멱등 키·깨진 JSON)·422(요청 모양)', async () => {
  failure(await send({ contacts: [{ name: 'x', phone: null }] }, { cookie: null }), 401, 'UNAUTHENTICATED');
  failure(await send({ contacts: [{ name: 'x', phone: null }] }, { key: null }), 400, 'INVALID_IDEMPOTENCY_KEY');
  failure(await send(null, { raw: '{"contacts": [' }), 400, 'BAD_REQUEST');
  const shapes = [
    [{}, 'contacts', 'REQUIRED'],
    [{ contacts: [] }, 'contacts', 'REQUIRED'],
    [{ contacts: [{ name: 'x', phone: null }], shopId: shopB }, 'shopId', 'NOT_ALLOWED'],
    [{ contacts: [{ name: 'x' }] }, 'contacts[0].phone', 'INVALID'],
    [{ contacts: [{ name: 'x', phone: null, memo: 'm' }] }, 'contacts[0].memo', 'NOT_ALLOWED'],
    [{ contacts: [{ name: 'x'.repeat(201), phone: null }] }, 'contacts[0].name', 'INVALID'],
    [{ contacts: ['x'] }, 'contacts[0]', 'INVALID'],
  ];
  for (const [body, field, code] of shapes) {
    const res = await send(body);
    failure(res, 422, 'VALIDATION_FAILED');
    assert.ok(res.body.error.details.fields.some((f) => f.field === field && f.code === code), JSON.stringify(body).slice(0, 60));
  }
});

test('2,000명까지 한 번에 받고(기본 본문 한도 100KB를 넘는 크기), 2,001명은 422 TOO_MANY다', async () => {
  const many = Array.from({ length: 2000 }, (_, i) => ({ name: `합성 손님 ${i} ${'가'.repeat(30)}`, phone: `0109${String(i).padStart(7, '0')}` }));
  assert.ok(JSON.stringify({ contacts: many }).length > 100_000);
  const res = await send({ contacts: many });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.contactImport.totals.created, 2000);
  const over = await send({ contacts: [...many, { name: '하나 더', phone: null }] });
  failure(over, 422, 'VALIDATION_FAILED');
  assert.deepEqual(over.body.error.details.fields, [{ field: 'contacts', code: 'TOO_MANY' }]);
});

test('본문 한도(2MB)를 넘으면 413도 공통 응답이다', async () => {
  failure(await send(null, { raw: JSON.stringify({ contacts: [{ name: 'x'.repeat(2_200_000), phone: null }] }) }), 413, 'PAYLOAD_TOO_LARGE');
});
