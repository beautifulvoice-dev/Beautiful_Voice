// 고객·메모 9개(조회 4개 #168 + 쓰기 5개)의 공통 응답(success·data·error) — 실제 PostgreSQL + Nest 앱.
// Accept에 공통 미디어 타입이 있을 때만 감싸고, 없으면 지금 모양 그대로다(기존 웹·앱 보호).
// 설계: 해나 12/05 API 변경 설계 9절(T1~T14). 합성 데이터만 쓴다(절대 규칙 8).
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
const { requestFingerprint } = require('../dist/common/idempotency.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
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
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic Envelope A'), ($2, 'Synthetic Envelope B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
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

// envelope: true면 공통 표현을 고른다. raw는 JSON이 아닌 본문(깨진 JSON)을 그대로 보낼 때.
async function call(method, path, { cookie = ownerA, bearer, body, raw, key = randomUUID(), envelope = true } = {}) {
  const headers = { Accept: envelope ? ENVELOPE : 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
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
const C = '/api/customers';
// 준비 데이터는 옛 표현으로 만든다.
const add = async (body, opts) => (await call('POST', C, { body, envelope: false, ...opts })).body;
const addNote = async (id, content) => assert.equal((await call('POST', `${C}/${id}/notes`, { body: { content }, envelope: false })).status, 201);

function assertEnvelope(res, status, dataKeys) {
  assert.equal(res.status, status);
  assert.equal(res.type, ENVELOPE);
  assert.match(res.vary ?? '', /Accept/i);
  assert.equal(res.body.success, true);
  assert.equal(res.body.error, null);
  assert.deepEqual(Object.keys(res.body.data).sort(), [...dataKeys].sort());
  return res.body.data;
}

function assertFailure(res, status, code) {
  assert.equal(res.status, status);
  assert.equal(res.type, ENVELOPE);
  assert.equal(res.body.success, false);
  assert.equal(res.body.data, null);
  assert.equal(res.body.error.code, code);
  assert.equal(typeof res.body.error.message, 'string');
  assert.equal(typeof res.body.error.details, 'object');
  return res.body.error;
}

test('T1: 조회 4개는 공통 표현을 고르면 data 안 리소스 이름으로 감싼다', async () => {
  const { id } = await add({ name: '공통 합성 고객', phone: '01070000001' });
  await addNote(id, '합성 기록');

  const list = assertEnvelope(await call('GET', `${C}?q=${encodeURIComponent('공통 합성')}`), 200, ['customers', 'nextCursor']);
  assert.deepEqual(list.customers.map((c) => c.id), [id]);
  assert.equal(list.nextCursor, null);

  const same = assertEnvelope(await call('POST', `${C}/same-name-check`, { body: { name: '공통 합성 고객' }, key: null }), 200, ['needsReview', 'candidates']);
  assert.deepEqual(same.candidates.map((c) => c.customerId), [id]);

  const got = assertEnvelope(await call('GET', `${C}/${id}`), 200, ['customer']);
  assert.deepEqual([got.customer.id, got.customer.name], [id, '공통 합성 고객']);

  const notes = assertEnvelope(await call('GET', `${C}/${id}/notes`), 200, ['notes', 'nextCursor']);
  assert.deepEqual(notes.notes.map((n) => n.content), ['합성 기록']);
  assert.deepEqual(Object.keys(notes.notes[0]).sort(), ['content', 'createdAt', 'createdSource', 'id'], '부모 고객 id는 주소에 있어 응답에 없다');
});

test('T2: Accept가 application/json이면 지금 모양 그대로다(기존 소비자 보호)', async () => {
  const created = await call('POST', C, { body: { name: '옛 표현 합성' }, envelope: false });
  assert.deepEqual([created.status, created.type, created.body.success, created.body.name], [201, 'application/json', undefined, '옛 표현 합성']);
  const id = created.body.id;
  const list = await call('GET', `${C}?q=${encodeURIComponent('옛 표현')}`, { envelope: false });
  assert.deepEqual(Object.keys(list.body).sort(), ['items', 'nextCursor']);
  const got = await call('GET', `${C}/${id}`, { envelope: false });
  assert.equal(got.body.id, id);
  const notes = await call('GET', `${C}/${id}/notes`, { envelope: false });
  assert.deepEqual(notes.body, { items: [], nextCursor: null });
  const missing = await call('GET', `${C}/${randomUUID()}`, { envelope: false });
  assert.deepEqual([missing.status, missing.type, missing.body.code, missing.body.success], [404, 'application/json', 'NOT_FOUND', undefined]);
});

test('T3·T4: 앱 Bearer도 웹 쿠키와 같은 결과다', async () => {
  const mine = await add({ name: '세션 공통 합성' });
  const viaWeb = assertEnvelope(await call('GET', `${C}/${mine.id}`), 200, ['customer']);
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const viaApp = assertEnvelope(await call('GET', `${C}/${mine.id}`, { cookie: '', bearer }), 200, ['customer']);
  assert.deepEqual(viaApp.customer, viaWeb.customer);
});

test('T5·T6: 미로그인은 401, 다른 매장 고객은 404 — 둘 다 공통 오류 표현', async () => {
  assertFailure(await call('GET', C, { cookie: '' }), 401, 'UNAUTHENTICATED');
  const mine = await add({ name: '격리 합성' });
  await addNote(mine.id, '격리 합성 기록');
  assertFailure(await call('GET', `${C}/${mine.id}`, { cookie: ownerB }), 404, 'NOT_FOUND');
  assertFailure(await call('GET', `${C}/${mine.id}/notes`, { cookie: ownerB }), 404, 'NOT_FOUND');
  // 다른 매장 목록에도 보이지 않는다.
  const otherList = assertEnvelope(await call('GET', `${C}?q=${encodeURIComponent('격리 합성')}`, { cookie: ownerB }), 200, ['customers', 'nextCursor']);
  assert.deepEqual(otherList.customers, []);
  // 동명이인 확인은 조회라 404가 아니라 "후보 없음" — 다른 매장 고객을 후보로 보여 주지 않는다.
  const otherShop = assertEnvelope(await call('POST', `${C}/same-name-check`, { cookie: ownerB, body: { name: '격리 합성' }, key: null }), 200, ['needsReview', 'candidates']);
  assert.deepEqual(otherShop, { needsReview: false, candidates: [] });
});

test('T7: 동명이인 확인의 입력 오류 422는 칸별 details를 싣는다', async () => {
  const bad = assertFailure(await call('POST', `${C}/same-name-check`, { body: { name: ' ' }, key: null }), 422, 'VALIDATION_FAILED');
  assert.deepEqual(bad.details.fields.map((f) => f.field), ['name']);
});

test('T14: 고객·메모 목록은 data.nextCursor로 다음 쪽을 이어 읽는다', async () => {
  const c = await add({ name: '쪽 넘김 합성' });
  for (let i = 1; i <= 3; i += 1) await addNote(c.id, `합성 기록 ${i}`);
  const first = assertEnvelope(await call('GET', `${C}/${c.id}/notes?limit=2`), 200, ['notes', 'nextCursor']);
  assert.equal(first.notes.length, 2);
  assert.equal(typeof first.nextCursor, 'string');
  const second = assertEnvelope(await call('GET', `${C}/${c.id}/notes?limit=2&cursor=${first.nextCursor}`), 200, ['notes', 'nextCursor']);
  assert.equal(second.notes.length, 1);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.notes, ...second.notes].map((n) => n.id)).size, 3, '겹치지 않는다');

  for (const name of ['쪽 합성 하나', '쪽 합성 둘', '쪽 합성 셋']) await add({ name });
  const page1 = assertEnvelope(await call('GET', `${C}?q=${encodeURIComponent('쪽 합성')}&limit=2`), 200, ['customers', 'nextCursor']);
  const page2 = assertEnvelope(await call('GET', `${C}?q=${encodeURIComponent('쪽 합성')}&limit=2&cursor=${page1.nextCursor}`), 200, ['customers', 'nextCursor']);
  assert.deepEqual([page1.customers.length, page2.customers.length, page2.nextCursor], [2, 1, null]);
});

test('T8: 쓰기 5개도 공통 표현을 고르면 상태 코드를 지키며 data 안 리소스 이름으로 감싼다', async () => {
  const created = assertEnvelope(await call('POST', C, { body: { name: '쓰기 합성 고객', phone: '01070000011' } }), 201, ['customer']);
  const id = created.customer.id;
  const patched = assertEnvelope(await call('PATCH', `${C}/${id}`, { body: { version: 1, memo: '합성 메모' } }), 200, ['customer']);
  assert.equal(patched.customer.version, 2);
  const inactive = assertEnvelope(await call('PUT', `${C}/${id}/active`, { body: { version: 2, active: false } }), 200, ['customer']);
  assert.equal(inactive.customer.active, false);
  const optOut = assertEnvelope(await call('PUT', `${C}/${id}/sms-opt-out`, { body: { version: 3, smsOptOut: true } }), 200, ['customer']);
  assert.equal(optOut.customer.smsOptOut, true);
  const note = assertEnvelope(await call('POST', `${C}/${id}/notes`, { body: { content: '합성 기록' } }), 201, ['note']);
  assert.equal(note.note.content, '합성 기록');
  assert.equal('customerId' in note.note, false, '추가 응답에도 부모 고객 id가 없다');
});

test('T6-쓰기: 다른 매장 고객 쓰기는 404 공통 오류이고 아무것도 바꾸지 않는다', async () => {
  const mine = await add({ name: '쓰기 격리 합성' });
  for (const [method, path, body] of [
    ['PATCH', `${C}/${mine.id}`, { version: 1, memo: '남의 매장' }],
    ['PUT', `${C}/${mine.id}/active`, { version: 1, active: false }],
    ['PUT', `${C}/${mine.id}/sms-opt-out`, { version: 1, smsOptOut: true }],
    ['POST', `${C}/${mine.id}/notes`, { content: '남의 매장 기록' }],
  ]) {
    assertFailure(await call(method, path, { cookie: ownerB, body }), 404, 'NOT_FOUND');
  }
  const after = await call('GET', `${C}/${mine.id}`, { envelope: false });
  assert.deepEqual([after.body.version, after.body.memo, after.body.active, after.body.smsOptOut], [1, null, true, false]);
  const notes = await admin.query('SELECT count(*)::int AS n FROM crm.customer_notes WHERE customer_id = $1', [mine.id]);
  assert.equal(notes.rows[0].n, 0, '다른 매장의 기록 추가도 저장되지 않는다');
});

test('T9: 입력 오류 422는 칸별 details를, 버전 충돌 409는 currentVersion을 그대로 싣는다', async () => {
  const bad = assertFailure(await call('POST', C, { body: { name: ' ', phone: '1234' } }), 422, 'VALIDATION_FAILED');
  assert.deepEqual(bad.details.fields.map((f) => f.field).sort(), ['name', 'phone']);
  assert.equal(JSON.stringify(bad).includes('1234'), false, '오류에 입력값(개인정보)을 되돌려 보내지 않는다');

  const c = await add({ name: '충돌 합성' });
  assert.equal((await call('PATCH', `${C}/${c.id}`, { body: { version: 1, memo: '먼저' }, envelope: false })).status, 200);
  for (const [method, path, body] of [
    ['PATCH', `${C}/${c.id}`, { version: 1, memo: '나중' }],
    ['PUT', `${C}/${c.id}/active`, { version: 1, active: false }],
    ['PUT', `${C}/${c.id}/sms-opt-out`, { version: 1, smsOptOut: true }],
  ]) {
    assert.deepEqual(assertFailure(await call(method, path, { body }), 409, 'VERSION_CONFLICT').details, { currentVersion: 2 });
  }
});

test('T10·T11: 같은 키·같은 본문은 재생, 같은 키·다른 본문은 422 IDEMPOTENCY_KEY_REUSED(409 버전 충돌과 다름)', async () => {
  const key = randomUUID();
  const body = { name: '멱등 합성', phone: '01070000009' };
  const first = assertEnvelope(await call('POST', C, { body, key }), 201, ['customer']);
  const again = await call('POST', C, { body, key });
  assert.equal(again.replayed, 'true');
  assert.deepEqual(assertEnvelope(again, 201, ['customer']), first);
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM crm.customer WHERE shop_id = $1 AND phone = $2', [shopA, '01070000009']);
  assert.equal(rows[0].n, 1);
  assertFailure(await call('POST', C, { body: { ...body, name: '다른 본문 합성' }, key }), 422, 'IDEMPOTENCY_KEY_REUSED');
});

test('T12: 전환 전 옛 주소·옛 표현으로 저장된 키를 세션 주소·공통 표현으로 재시도해도 한 번만 저장된다', async () => {
  // 옛 주소(/api/shops/{shopId}/customers) 쓰기가 남긴 그대로 — 고객 행 + 옛 주소 지문의 키(키는 만료되지 않는다, ShopSessionGuard).
  const key = randomUUID();
  const body = { name: '전환 재시도 합성', phone: '01070000010' };
  const legacy = await add(body);
  await admin.query(
    'INSERT INTO crm.idempotency_key (shop_id, key, request_hash, response_status, response_body) VALUES ($1, $2, $3, 201, $4)',
    [shopA, key, requestFingerprint('POST', `/api/shops/${shopA}/customers`, body), JSON.stringify(legacy)],
  );
  const retried = await call('POST', C, { body, key });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 201, ['customer']).customer, legacy, '저장된 본문을 공통 표현으로만 감싼다');
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM crm.customer WHERE shop_id = $1 AND phone = $2', [shopA, '01070000010']);
  assert.equal(rows[0].n, 1);
});

test('T13: 깨진 JSON 본문은 라우팅 전 400이어도 공통 표현을 고르면 공통 오류로 준다', async () => {
  const c = await add({ name: '깨진 본문 합성' });
  for (const [method, path] of [
    ['POST', C],
    ['POST', `${C}/same-name-check`],
    ['PATCH', `${C}/${c.id}`],
    ['PUT', `${C}/${c.id}/active`],
    ['PUT', `${C}/${c.id}/sms-opt-out`],
    ['POST', `${C}/${c.id}/notes`],
  ]) {
    const wrapped = await call(method, path, { raw: '{"name":' });
    assertFailure(wrapped, 400, 'BAD_REQUEST');
    assert.doesNotMatch(wrapped.body.error.message, /JSON|Unexpected/, `${method} ${path}: 파서 내부 문구 대신 안내 문구`);
    const plain = await call(method, path, { raw: '{"name":', envelope: false });
    assert.deepEqual([plain.status, plain.type, plain.body.code, plain.body.success], [400, 'application/json', 'BAD_REQUEST', undefined]);
  }
  // 너무 큰 본문(기본 한도 100KB)은 500이 아니라 413이다(#169 리뷰).
  const big = JSON.stringify({ name: '합'.repeat(60_000) });
  const tooLarge = assertFailure(await call('POST', C, { raw: big }), 413, 'PAYLOAD_TOO_LARGE');
  assert.equal(tooLarge.message, '요청 내용이 너무 커요.');
  const plainLarge = await call('POST', C, { raw: big, envelope: false });
  assert.deepEqual([plainLarge.status, plainLarge.type, plainLarge.body.code], [413, 'application/json', 'PAYLOAD_TOO_LARGE']);
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM crm.customer WHERE shop_id = $1 AND length(name) > 1000', [shopA]);
  assert.equal(rows[0].n, 0);
});
