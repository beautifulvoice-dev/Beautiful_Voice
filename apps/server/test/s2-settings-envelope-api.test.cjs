// 설정 6개(영업시간·매장 안내 정보·예약 규칙 GET·PUT), 휴무 3개, 메뉴·담당자 6개의 세션 주소와 공통 응답(success·data·error) — 실제 PostgreSQL + Nest 앱.
// 설계: 해나 12/06 설정 PR 설계(D1~D4)·휴무 PR 설계(D1~D5)·메뉴·담당자 PR 설계(D1~D5). 합성 데이터만 쓴다(절대 규칙 8).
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
const { CatalogController } = require('../dist/settings/catalog.controller.js');
const { CatalogService } = require('../dist/settings/catalog.service.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');
const { requestFingerprint } = require('../dist/common/idempotency.js');

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const SECRET = 'd2'.repeat(32);
const env = { KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret', KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET };
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic Settings A'), ($2, 'Synthetic Settings B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [SettingsController, CatalogController], providers: [DatabaseService, SettingsService, CatalogService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'shop_closure', 'menu', 'staff', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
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
  const header = (name) => res.headers.get(name);
  return { status: res.status, body: text ? JSON.parse(text) : null, type: header('content-type')?.split(';')[0], vary: header('vary'), replayed: header('idempotent-replayed') };
}
const S = '/api/settings';
const HOURS = { 1: [{ open: '10:00', close: '19:00' }] };
const INFO = { refundPolicy: '합성 환불 안내', naverPlaceUrl: 'https://example.com/place/9', instagramUrl: null, landingUrl: null, locationText: '합성시 1층' };

function assertEnvelope(res, status, dataKeys) {
  assert.deepEqual([res.status, res.type, res.body.success, res.body.error], [status, ENVELOPE, true, null]);
  assert.match(res.vary ?? '', /Accept/i);
  assert.deepEqual(Object.keys(res.body.data).sort(), [...dataKeys].sort());
  return res.body.data;
}

function assertFailure(res, status, code) {
  assert.deepEqual([res.status, res.type, res.body.success, res.body.data, res.body.error.code], [status, ENVELOPE, false, null, code]);
  assert.deepEqual([typeof res.body.error.message, typeof res.body.error.details], ['string', 'object']);
  return res.body.error;
}

test('E1: 설정 6개는 세션 주소에서 공통 표현을 고르면 200을 지키며 data에 감싼다', async () => {
  // 영업시간 2단계: 공통 응답은 요일 배열 하나. 저장 본문은 요일 배열(권장)과 옛 요일 키 객체를 둘 다 받는다.
  // 옛 JSON(앱)은 요일 키 객체 + businessHoursByDay 그대로다.
  const DAYS = [{ weekday: 1, windows: HOURS[1] }];
  const savedHours = assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: HOURS } }), 200, ['businessHours']);
  assert.deepEqual(savedHours.businessHours, DAYS, '옛 객체로 저장해도 공통 응답은 요일 배열');
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/business-hours`), 200, ['businessHours']), { businessHours: DAYS });
  const savedDays = assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: DAYS } }), 200, ['businessHours']);
  assert.deepEqual(savedDays.businessHours, DAYS);
  assert.deepEqual((await call('GET', `${S}/business-hours`, { envelope: false })).body, { businessHours: HOURS, businessHoursByDay: DAYS });
  const savedPlain = await call('PUT', `${S}/business-hours`, { body: { businessHours: DAYS }, envelope: false });
  assert.deepEqual([savedPlain.status, savedPlain.body], [200, { businessHours: HOURS }], '옛 JSON 저장 응답은 요일 키 객체 그대로');
  // 모든 요일 휴무(빈 배열)와 미설정(null)은 공통 응답에서도 구분된다.
  assert.deepEqual(assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: [] } }), 200, ['businessHours']), { businessHours: [] });
  assert.deepEqual(assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: null } }), 200, ['businessHours']), { businessHours: null });
  assert.deepEqual(assertEnvelope(await call('PUT', `${S}/business-hours`, { body: { businessHours: DAYS } }), 200, ['businessHours']), { businessHours: DAYS });

  assert.deepEqual(assertEnvelope(await call('PUT', `${S}/shop-info`, { body: INFO }), 200, ['shopInfo']).shopInfo, { ...INFO, ownerContactPhone: null });
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/shop-info`), 200, ['shopInfo']).shopInfo, { ...INFO, ownerContactPhone: null });

  const rules = assertEnvelope(await call('PUT', `${S}/appointment-rules`, { body: { requireStaffSelection: true } }), 200, ['requireStaffSelection', 'ledgerMoveUntil']);
  assert.equal(rules.requireStaffSelection, true);
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/appointment-rules`), 200, ['requireStaffSelection', 'ledgerMoveUntil']), { requireStaffSelection: true, ledgerMoveUntil: null });
});

test('E2: Accept가 application/json이면 지금 모양 그대로이고, 앱 Bearer도 같은 값이다', async () => {
  const plain = await call('GET', `${S}/shop-info`, { envelope: false });
  assert.deepEqual([plain.status, plain.type, plain.body.success], [200, 'application/json', undefined]);
  assert.deepEqual(assertEnvelope(await call('GET', `${S}/shop-info`), 200, ['shopInfo']).shopInfo, plain.body);

  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const viaApp = assertEnvelope(await call('GET', `${S}/business-hours`, { cookie: '', bearer }), 200, ['businessHours']);
  assert.deepEqual(viaApp.businessHours, (await call('GET', `${S}/business-hours`, { envelope: false })).body.businessHoursByDay);
});

test('E3: 미로그인은 401 공통 오류, 다른 매장 세션은 자기 매장 설정만 보고 바꾼다', async () => {
  assertFailure(await call('GET', `${S}/shop-info`, { cookie: '' }), 401, 'UNAUTHENTICATED');
  const before = (await call('GET', `${S}/shop-info`, { envelope: false })).body;
  // 세션 주소는 로그인한 매장만 본다 — B의 세션으로는 B의 빈 설정이다.
  const other = assertEnvelope(await call('GET', `${S}/shop-info`, { cookie: ownerB }), 200, ['shopInfo']);
  assert.equal(other.shopInfo.refundPolicy, null);
  // B의 저장은 B에만 쓰인다 — A의 설정은 그대로다.
  const savedB = assertEnvelope(await call('PUT', `${S}/shop-info`, { cookie: ownerB, body: { ...INFO, refundPolicy: '다른 매장 합성' } }), 200, ['shopInfo']);
  assert.equal(savedB.shopInfo.refundPolicy, '다른 매장 합성');
  assert.deepEqual((await call('GET', `${S}/shop-info`, { envelope: false })).body, before);
});

test('E4: 설정 오류 422는 공통 오류에 details를 그대로 싣는다', async () => {
  const hours = assertFailure(await call('PUT', `${S}/business-hours`, { body: { businessHours: { 2: [{ open: '18:00', close: '10:00' }] } } }), 422, 'SETTINGS_INVALID');
  assert.deepEqual(hours.details, { reason: 'OPEN_NOT_BEFORE_CLOSE', at: '2[0]' });
  // 요일 배열 본문도 오류 위치는 요일 기준이고, 같은 요일 두 번은 INVALID_WEEKDAY다. 둘 다 저장하지 않는다.
  const before = (await call('GET', `${S}/business-hours`, { envelope: false })).body;
  const dayBad = assertFailure(await call('PUT', `${S}/business-hours`, { body: { businessHours: [{ weekday: 2, windows: [{ open: '18:00', close: '10:00' }] }] } }), 422, 'SETTINGS_INVALID');
  assert.deepEqual(dayBad.details, { reason: 'OPEN_NOT_BEFORE_CLOSE', at: '2[0]' });
  const twice = [{ weekday: 3, windows: [{ open: '10:00', close: '12:00' }] }, { weekday: 3, windows: [{ open: '13:00', close: '15:00' }] }];
  const dup = assertFailure(await call('PUT', `${S}/business-hours`, { body: { businessHours: twice } }), 422, 'SETTINGS_INVALID');
  assert.deepEqual(dup.details, { reason: 'INVALID_WEEKDAY', at: '3' });
  assert.deepEqual((await call('GET', `${S}/business-hours`, { envelope: false })).body, before);
  const info = assertFailure(await call('PUT', `${S}/shop-info`, { body: { ...INFO, landingUrl: 'javascript:alert(1)' } }), 422, 'VALIDATION_FAILED');
  assert.deepEqual(info.details, { fields: [{ field: 'landingUrl', code: 'INVALID_URL' }] });
  assertFailure(await call('PUT', `${S}/appointment-rules`, { body: { requireStaffSelection: 'yes' } }), 422, 'VALIDATION_FAILED');
});

test('E5: 전환 전 옛 주소·옛 표현으로 저장된 키를 세션 주소·공통 표현으로 재시도하면 재생한다', async () => {
  // 옛 주소(/api/shops/{shopId}/settings/shop-info) 쓰기가 남긴 그대로 — 저장된 설정 + 옛 주소 지문의 키(키는 만료되지 않는다, ShopSessionGuard).
  const key = randomUUID();
  const body = { ...INFO, locationText: '재시도 합성 2층' };
  const legacy = await call('PUT', `${S}/shop-info`, { body, envelope: false });
  assert.equal(legacy.status, 200);
  await admin.query(
    'INSERT INTO crm.idempotency_key (shop_id, key, request_hash, response_status, response_body) VALUES ($1, $2, $3, 200, $4)',
    [shopA, key, requestFingerprint('PUT', `/api/shops/${shopA}/settings/shop-info`, body), JSON.stringify(legacy.body)],
  );
  const retried = await call('PUT', `${S}/shop-info`, { body, key });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 200, ['shopInfo']).shopInfo, legacy.body, '저장된 본문을 공통 표현으로만 감싼다');
  assertFailure(await call('PUT', `${S}/shop-info`, { body: { ...body, locationText: '다른 본문' }, key }), 422, 'IDEMPOTENCY_KEY_REUSED');
});

test('E6: 깨진 JSON은 설정 PUT에서 공통 400이고, 공통 응답 대상이 아닌 경로의 413은 일반 JSON이다', async () => {
  for (const path of [`${S}/business-hours`, `${S}/shop-info`, `${S}/appointment-rules`]) {
    const wrapped = assertFailure(await call('PUT', path, { raw: '{"businessHours":' }), 400, 'BAD_REQUEST');
    assert.doesNotMatch(wrapped.message, /JSON|Unexpected/, `${path}: 파서 내부 문구 대신 안내 문구`);
    const plain = await call('PUT', path, { raw: '{"businessHours":', envelope: false });
    assert.deepEqual([plain.status, plain.type, plain.body.code], [400, 'application/json', 'BAD_REQUEST']);
  }
  const big = JSON.stringify({ refundPolicy: '합'.repeat(60_000) });
  assertFailure(await call('PUT', `${S}/shop-info`, { raw: big }), 413, 'PAYLOAD_TOO_LARGE');
  // 공통 응답 대상이 아닌 경로는 Accept로 공통 표현을 골라도 413 일반 JSON(#169 리뷰). 본문 파서는 라우팅 전이라, 다른 리소스를 옮겨도
  // 뜻이 바뀌지 않게 어디에도 없는 경로로 본다(#194 리뷰 🟡1).
  const notTarget = await call('POST', '/api/not-a-negotiated-route', { raw: JSON.stringify({ body: '합'.repeat(60_000) }) });
  assert.deepEqual([notTarget.status, notTarget.type, notTarget.body.code, notTarget.body.success], [413, 'application/json', 'PAYLOAD_TOO_LARGE', undefined]);
});

const CLOSURES = '/api/closures';
const clearClosures = () => admin.query('DELETE FROM crm.shop_closure WHERE shop_id IN ($1, $2)', [shopA, shopB]);

test('C1: 휴무 3개는 세션 주소에서 공통 표현을 고르면 목록 closures·추가 closure로 감싸고, 삭제는 204 본문 없음이다', async () => {
  await clearClosures();
  const added = assertEnvelope(await call('POST', CLOSURES, { body: { kind: 'weekly', weekday: 7, note: '합성 정기 휴무' } }), 201, ['closure']).closure;
  assert.deepEqual([added.kind, added.weekday, added.note], ['weekly', 7, '합성 정기 휴무']);
  assert.deepEqual(assertEnvelope(await call('GET', CLOSURES), 200, ['closures']).closures, [added]);
  const removed = await call('DELETE', `${CLOSURES}/${added.id}`);
  assert.deepEqual([removed.status, removed.body], [204, null]);
  assert.deepEqual(assertEnvelope(await call('GET', CLOSURES), 200, ['closures']).closures, []);
});

test('C2: Accept가 application/json이면 지금 모양({ items }·Closure) 그대로이고, 앱 Bearer도 같은 값이다', async () => {
  await clearClosures();
  const plain = await call('POST', CLOSURES, { body: { kind: 'holiday', startDate: '2026-12-25', endDate: '2026-12-25' }, envelope: false });
  assert.deepEqual([plain.status, plain.type, plain.body.kind, plain.body.success], [201, 'application/json', 'holiday', undefined]);
  const list = await call('GET', CLOSURES, { envelope: false });
  assert.deepEqual([list.type, list.body], ['application/json', { items: [plain.body] }]);
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  assert.deepEqual(assertEnvelope(await call('GET', CLOSURES, { cookie: '', bearer }), 200, ['closures']).closures, [plain.body]);
});

test('C3: 다른 매장·없는 휴무는 404, 잘못된 휴무는 422 — 공통 오류이고 아무것도 바꾸지 않는다', async () => {
  await clearClosures();
  const mine = (await call('POST', CLOSURES, { body: { kind: 'weekly', weekday: 1 }, envelope: false })).body;
  assert.deepEqual(assertEnvelope(await call('GET', CLOSURES, { cookie: ownerB }), 200, ['closures']).closures, []);
  assertFailure(await call('DELETE', `${CLOSURES}/${mine.id}`, { cookie: ownerB }), 404, 'NOT_FOUND');
  assertFailure(await call('DELETE', `${CLOSURES}/not-a-uuid`), 404, 'NOT_FOUND');
  // B의 추가는 B에만 쓰인다 — 아래에서 A의 목록이 그대로인지 본다.
  assert.equal((await call('POST', CLOSURES, { cookie: ownerB, body: { kind: 'weekly', weekday: 2 } })).status, 201);
  const bad = assertFailure(await call('POST', CLOSURES, { body: { kind: 'holiday', startDate: '2026-12-05', endDate: '2026-12-01' } }), 422, 'SETTINGS_INVALID');
  assert.deepEqual(bad.details, { reason: 'START_AFTER_END' });
  assert.deepEqual((await call('GET', CLOSURES, { envelope: false })).body.items, [mine]);
});

test('C4: 옛 표현으로 추가한 휴무를 공통 표현으로 재시도하면 재생하고, 깨진 JSON·413은 공통 오류다', async () => {
  await clearClosures();
  const key = randomUUID();
  const body = { kind: 'vacation', startDate: '2026-12-30', endDate: '2027-01-02' };
  const plain = await call('POST', CLOSURES, { body, key, envelope: false });
  const retried = await call('POST', CLOSURES, { body, key });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 201, ['closure']).closure, plain.body, '저장된 본문을 공통 표현으로만 감싼다');
  assert.equal((await call('GET', CLOSURES, { envelope: false })).body.items.length, 1, '한 번만 저장');
  assertFailure(await call('POST', CLOSURES, { raw: '{"kind":' }), 400, 'BAD_REQUEST');
  assertFailure(await call('POST', CLOSURES, { raw: JSON.stringify({ note: '합'.repeat(60_000) }) }), 413, 'PAYLOAD_TOO_LARGE');
});

test('M1: 메뉴·담당자 6개는 세션 주소에서 공통 표현을 고르면 목록 menus·staff, 하나는 menu·staff로 감싼다(1단계: 옛 staffMember도 같은 값)', async () => {
  const menu = assertEnvelope(await call('POST', '/api/menus', { body: { name: '합성 페이셜', defaultDurationMin: 60 } }), 201, ['menu']).menu;
  assert.deepEqual([menu.name, menu.defaultDurationMin, menu.version], ['합성 페이셜', 60, 1]);
  const hidden = assertEnvelope(await call('PATCH', `/api/menus/${menu.id}`, { body: { version: 1, active: false } }), 200, ['menu']).menu;
  assert.deepEqual([hidden.active, hidden.version], [false, 2]);
  assert.deepEqual(assertEnvelope(await call('GET', '/api/menus'), 200, ['menus']).menus, []);
  assert.deepEqual(assertEnvelope(await call('GET', '/api/menus?includeInactive=true'), 200, ['menus']).menus, [hidden]);

  const added = assertEnvelope(await call('POST', '/api/staff', { body: { name: '합성 담당' } }), 201, ['staff', 'staffMember']);
  const member = added.staff;
  const patched = assertEnvelope(await call('PATCH', `/api/staff/${member.id}`, { body: { version: 1, name: '합성 담당2' } }), 200, ['staff', 'staffMember']);
  const renamed = patched.staff;
  // 배포 전에 열어 둔 웹은 staffMember를 읽는다 — 두 키가 같은 담당자여야 한다.
  assert.deepEqual([added.staffMember, patched.staffMember], [member, renamed]);
  assert.deepEqual([renamed.name, renamed.version], ['합성 담당2', 2]);
  assert.deepEqual(assertEnvelope(await call('GET', '/api/staff'), 200, ['staff']).staff, [renamed]);
});

test('M2: Accept가 application/json이면 지금 모양({ items }·Menu·Staff) 그대로이고, 앱 Bearer도 같은 값이다', async () => {
  const plain = await call('POST', '/api/staff', { body: { name: '합성 옛 표현' }, envelope: false });
  assert.deepEqual([plain.status, plain.type, plain.body.name, plain.body.success], [201, 'application/json', '합성 옛 표현', undefined]);
  const list = await call('GET', '/api/staff', { envelope: false });
  assert.deepEqual([list.type, list.body.items.at(-1)], ['application/json', plain.body]);
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  assert.deepEqual(assertEnvelope(await call('GET', '/api/staff', { cookie: '', bearer }), 200, ['staff']).staff, list.body.items);
  const menus = (await call('GET', '/api/menus', { envelope: false })).body.items;
  assert.deepEqual(assertEnvelope(await call('GET', '/api/menus'), 200, ['menus']).menus, menus);
});

test('M3: 다른 매장·없는 메뉴는 404, 잘못된 값 422·옛 version 409 — 공통 오류이고 아무것도 바꾸지 않는다', async () => {
  const menu = (await call('POST', '/api/menus', { body: { name: '합성 상담' }, envelope: false })).body;
  assertFailure(await call('PATCH', `/api/menus/${menu.id}`, { cookie: ownerB, body: { version: 1, name: '남의 매장' } }), 404, 'NOT_FOUND');
  assertFailure(await call('PATCH', `/api/staff/${randomUUID()}`, { body: { version: 1, name: '없음' } }), 404, 'NOT_FOUND');
  const bad = assertFailure(await call('POST', '/api/menus', { body: { name: ' ' } }), 422, 'VALIDATION_FAILED');
  assert.deepEqual(bad.details.fields, [{ field: 'name', code: 'NAME_REQUIRED' }]);
  const stale = assertFailure(await call('PATCH', `/api/menus/${menu.id}`, { body: { version: 9, name: '옛 버전' } }), 409, 'VERSION_CONFLICT');
  assert.equal(stale.details.currentVersion, 1);
  assert.equal(assertEnvelope(await call('GET', '/api/menus', { cookie: ownerB }), 200, ['menus']).menus.length, 0);
  assert.equal((await call('GET', '/api/menus', { envelope: false })).body.items.find((m) => m.id === menu.id).name, '합성 상담');
});

test('M4: 옛 표현으로 추가한 메뉴를 공통 표현으로 재시도하면 재생하고, 깨진 JSON·413은 공통 오류다', async () => {
  const key = randomUUID();
  const body = { name: '합성 재시도 메뉴' };
  const plain = await call('POST', '/api/menus', { body, key, envelope: false });
  const retried = await call('POST', '/api/menus', { body, key });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 201, ['menu']).menu, plain.body, '저장된 본문을 공통 표현으로만 감싼다');
  const all = (await call('GET', '/api/menus?includeInactive=true', { envelope: false })).body.items;
  assert.equal(all.filter((m) => m.name === body.name).length, 1, '한 번만 저장');
  for (const [method, path] of [['POST', '/api/menus'], ['PATCH', `/api/menus/${plain.body.id}`], ['POST', '/api/staff'], ['PATCH', `/api/staff/${randomUUID()}`]]) {
    assertFailure(await call(method, path, { raw: '{"name":' }), 400, 'BAD_REQUEST');
  }
  assertFailure(await call('POST', '/api/staff', { raw: JSON.stringify({ name: '합'.repeat(60_000) }) }), 413, 'PAYLOAD_TOO_LARGE');
});
