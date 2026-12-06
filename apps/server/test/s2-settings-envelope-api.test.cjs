// 설정 6개(영업시간·매장 안내 정보·예약 규칙 GET·PUT)의 세션 주소와 공통 응답(success·data·error) — 실제 PostgreSQL + Nest 앱.
// 휴무 3개는 이 PR에서 세션 주소만 연결하고, 공통 응답은 다음 PR에서 옮긴다.
// 설계: 해나 12/06 설정·휴무 PR 설계(D1~D4). 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { SettingsController } = require('../dist/settings/settings.controller.js');
const { SettingsService } = require('../dist/settings/settings.service.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const SECRET = 'd2'.repeat(32);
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
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic Settings A'), ($2, 'Synthetic Settings B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [SettingsController], providers: [DatabaseService, SettingsService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'shop_closure', 'shop_settings', 'user_membership']) {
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

// envelope: true면 공통 표현을 고른다. raw는 JSON이 아닌 본문(깨진 JSON·너무 큰 본문)을 그대로 보낼 때.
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
const S = '/api/settings';
const LEGACY = `/api/shops/${shopA}/settings`;
const HOURS = { 1: [{ open: '10:00', close: '19:00' }] };
const INFO = { refundPolicy: '합성 환불 안내', naverPlaceUrl: 'https://example.com/place/9', instagramUrl: null, landingUrl: null, locationText: '합성시 1층' };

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

test('E1: 설정 6개는 세션 주소에서 공통 표현을 고르면 200을 지키며 data에 감싼다', async () => {
  const savedHours = assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: HOURS } }), 200, ['businessHours']);
  assert.deepEqual(savedHours.businessHours, HOURS);
  const hours = assertEnvelope(await call('GET', `${S}/business-hours`), 200, ['businessHours', 'businessHoursByDay']);
  assert.deepEqual(hours.businessHoursByDay, [{ weekday: 1, windows: HOURS[1] }]);

  assert.deepEqual(assertEnvelope(await call('PUT', `${S}/shop-info`, { body: INFO }), 200, ['shopInfo']).shopInfo, INFO);
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/shop-info`), 200, ['shopInfo']).shopInfo, INFO);

  const rules = assertEnvelope(await call('PUT', `${S}/appointment-rules`, { body: { requireStaffSelection: true } }), 200, ['requireStaffSelection']);
  assert.equal(rules.requireStaffSelection, true);
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/appointment-rules`), 200, ['requireStaffSelection']), { requireStaffSelection: true });
});

test('E2: Accept가 application/json이면 지금 모양 그대로이고, 옛 주소·앱 Bearer도 같은 값이다', async () => {
  const plain = await call('GET', `${S}/shop-info`, { envelope: false });
  assert.deepEqual([plain.status, plain.type, plain.body.success], [200, 'application/json', undefined]);
  const legacy = await call('GET', `${LEGACY}/shop-info`, { envelope: false });
  assert.deepEqual(legacy.body, plain.body);
  assert.deepEqual(assertEnvelope(await call('GET', `${LEGACY}/shop-info`), 200, ['shopInfo']).shopInfo, plain.body);

  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const viaApp = assertEnvelope(await call('GET', `${S}/business-hours`, { cookie: '', bearer }), 200, ['businessHours', 'businessHoursByDay']);
  assert.deepEqual(viaApp, (await call('GET', `${LEGACY}/business-hours`, { envelope: false })).body);
});

test('E3: 미로그인은 401, 옛 주소로 다른 매장 설정은 404 — 공통 오류이고 아무것도 바꾸지 않는다', async () => {
  assertFailure(await call('GET', `${S}/shop-info`, { cookie: '' }), 401, 'UNAUTHENTICATED');
  const before = (await call('GET', `${S}/shop-info`, { envelope: false })).body;
  assertFailure(await call('GET', `${LEGACY}/shop-info`, { cookie: ownerB }), 404, 'SHOP_NOT_FOUND');
  assertFailure(await call('PUT', `${LEGACY}/shop-info`, { cookie: ownerB, body: { ...INFO, refundPolicy: '다른 매장 합성' } }), 404, 'SHOP_NOT_FOUND');
  assert.deepEqual((await call('GET', `${S}/shop-info`, { envelope: false })).body, before);
  // 세션 주소는 로그인한 매장만 본다 — B의 세션으로는 B의 빈 설정이다.
  const other = assertEnvelope(await call('GET', `${S}/shop-info`, { cookie: ownerB }), 200, ['shopInfo']);
  assert.equal(other.shopInfo.refundPolicy, null);
});

test('E4: 설정 오류 422는 공통 오류에 details를 그대로 싣는다', async () => {
  const hours = assertFailure(await call('PUT', `${S}/business-hours`, { body: { businessHours: { 2: [{ open: '18:00', close: '10:00' }] } } }), 422, 'SETTINGS_INVALID');
  assert.deepEqual(hours.details, { reason: 'OPEN_NOT_BEFORE_CLOSE', at: '2[0]' });
  const info = assertFailure(await call('PUT', `${S}/shop-info`, { body: { ...INFO, landingUrl: 'javascript:alert(1)' } }), 422, 'VALIDATION_FAILED');
  assert.deepEqual(info.details, { fields: [{ field: 'landingUrl', code: 'INVALID_URL' }] });
  assertFailure(await call('PUT', `${S}/appointment-rules`, { body: { requireStaffSelection: 'yes' } }), 422, 'VALIDATION_FAILED');
});

test('E5: 옛 주소·옛 표현으로 저장한 쓰기를 세션 주소·공통 표현으로 재시도하면 재생한다', async () => {
  const key = randomUUID();
  const body = { ...INFO, locationText: '재시도 합성 2층' };
  const legacy = await call('PUT', `${LEGACY}/shop-info`, { body, key, envelope: false });
  assert.equal(legacy.status, 200);
  const retried = await call('PUT', `${S}/shop-info`, { body, key });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 200, ['shopInfo']).shopInfo, legacy.body, '저장된 본문을 공통 표현으로만 감싼다');
  assertFailure(await call('PUT', `${S}/shop-info`, { body: { ...body, locationText: '다른 본문' }, key }), 422, 'IDEMPOTENCY_KEY_REUSED');
});

test('E6: 깨진 JSON은 설정 PUT에서 공통 400이고, 공통 응답 대상이 아닌 경로의 413은 일반 JSON이다', async () => {
  for (const path of [`${S}/business-hours`, `${S}/shop-info`, `${S}/appointment-rules`, `${LEGACY}/shop-info`]) {
    const wrapped = assertFailure(await call('PUT', path, { raw: '{"businessHours":' }), 400, 'BAD_REQUEST');
    assert.doesNotMatch(wrapped.message, /JSON|Unexpected/, `${path}: 파서 내부 문구 대신 안내 문구`);
    const plain = await call('PUT', path, { raw: '{"businessHours":', envelope: false });
    assert.deepEqual([plain.status, plain.type, plain.body.code], [400, 'application/json', 'BAD_REQUEST']);
  }
  const big = JSON.stringify({ refundPolicy: '합'.repeat(60_000) });
  assertFailure(await call('PUT', `${S}/shop-info`, { raw: big }), 413, 'PAYLOAD_TOO_LARGE');
  // 휴무는 아직 공통 응답 대상이 아니다 — Accept로 공통 표현을 골라도 413 일반 JSON(#169 리뷰).
  const notTarget = await call('POST', '/api/closures', { raw: JSON.stringify({ note: '합'.repeat(60_000) }) });
  assert.deepEqual([notTarget.status, notTarget.type, notTarget.body.code, notTarget.body.success], [413, 'application/json', 'PAYLOAD_TOO_LARGE', undefined]);
});

test('E7: 휴무 3개는 세션 주소로도 추가·목록·삭제가 되고, 응답은 아직 지금 모양이다', async () => {
  const added = await call('POST', '/api/closures', { body: { kind: 'weekly', weekday: 7 } });
  assert.deepEqual([added.status, added.type, added.body.kind, added.body.success], [201, 'application/json', 'weekly', undefined]);
  const listed = await call('GET', '/api/closures');
  assert.deepEqual(listed.body.items.map((c) => c.id), [added.body.id]);
  assert.deepEqual((await call('GET', '/api/closures', { cookie: ownerB })).body.items, []);
  assert.equal((await call('DELETE', `/api/closures/${added.body.id}`, { cookie: ownerB })).status, 404);
  assert.equal((await call('DELETE', `/api/closures/${added.body.id}`)).status, 204);
  assert.deepEqual((await call('GET', '/api/closures')).body.items, []);
});
