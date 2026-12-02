// F5 문자 양식 API(BEA-169, sms.openapi.yaml) + 019 기본 4종 채우기 + 027 사후 기본 문구 고침(S6-13). 합성 데이터만.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { SmsTemplateController } = require('../dist/sms-templates/sms-template.controller.js');
const { SmsTemplateService } = require('../dist/sms-templates/sms-template.service.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'ef'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const dir = join(__dirname, '..', 'db', 'migrations');
const MIGRATION_019 = '019-f5-default-sms-templates.sql';
const MIGRATION_027 = '027-s6-post-session-default-text.sql';
const KEYS = ['pre_visit', 'post_session', 'post_amount', 'post_general'];
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);
const tempDatabases = [];
let app;
let base;

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic SA'), ($2, 'Synthetic SB')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  // 매장 개설(S1)이 넣을 기본 4종을 019와 같은 문구로 넣는다 — 019 자체는 아래 임시 DB 테스트에서 확인한다.
  for (const shop of [shopA, shopB]) {
    await admin.query(
      `INSERT INTO crm.sms_templates (shop_id, template_key, body)
       SELECT $1, k, b FROM unnest($2::text[], $3::text[]) AS t (k, b)`,
      [shop, KEYS, await defaultBodies()],
    );
  }
  class TestModule {}
  Module({ controllers: [SmsTemplateController], providers: [DatabaseService, SmsTemplateService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'sms_templates', 'user_membership', 'shop_settings']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
    for (const name of tempDatabases) await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

/** 019 파일의 VALUES에서 문구를 꺼내지 않고, 임시 DB에 019를 적용해 읽는다(문구를 테스트에 두 번 적지 않게). */
let cachedBodies;
async function defaultBodies() {
  if (cachedBodies) return cachedBodies;
  const client = await databaseBefore019(['Synthetic one']);
  await apply019(client);
  const { rows } = await client.query('SELECT template_key, body FROM crm.sms_templates ORDER BY array_position($1::text[], template_key)', [KEYS]);
  cachedBodies = rows.map((r) => r.body);
  await client.end();
  return cachedBodies;
}

async function databaseBefore019(shopNames) {
  return databaseBefore('019', shopNames);
}

/** 임시 DB에 prefix보다 앞 번호 마이그레이션을 모두 적용하고 합성 매장을 넣는다. */
async function databaseBefore(prefix, shopNames) {
  const name = `bv_mig${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  tempDatabases.push(name);
  const url = new URL(process.env.DATABASE_MIGRATION_URL);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  await client.query('CREATE SCHEMA IF NOT EXISTS crm');
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < prefix).sort()) {
    await client.query(await readFile(join(dir, file), 'utf8'));
  }
  for (const shopName of shopNames) await client.query('INSERT INTO crm.shop (name) VALUES ($1)', [shopName]);
  return client;
}

async function apply019(client) {
  await applyMigration(client, MIGRATION_019);
}

async function applyMigration(client, file) {
  await client.query('BEGIN');
  try {
    await client.query(await readFile(join(dir, file), 'utf8'));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function call(method, path, { cookie = ownerA, body, key = randomUUID() } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') };
}
const list = (opts) => call('GET', '/api/sms-templates', opts);
const patch = (id, body, opts) => call('PATCH', `/api/sms-templates/${id}`, { body, ...opts });
async function template(key, opts) {
  return (await list(opts)).body.items.find((t) => t.key === key);
}

test('019: 지금 있는 매장마다 기본 4종을 채우고, 다시 돌려도 이미 있는 칸은 건드리지 않는다', async () => {
  const client = await databaseBefore019(['Synthetic one', 'Synthetic two']);
  const { rows: [shop] } = await client.query("SELECT id FROM crm.shop WHERE name = 'Synthetic two'");
  await client.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'pre_visit', '원장이 고친 합성 문구')", [shop.id]);
  await apply019(client);
  await apply019(client);
  const { rows } = await client.query(
    'SELECT s.name, t.template_key, t.body FROM crm.sms_templates t JOIN crm.shop s ON s.id = t.shop_id ORDER BY s.name, t.template_key');
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.filter((r) => r.name === 'Synthetic one').map((r) => r.template_key).sort(), [...KEYS].sort());
  assert.equal(rows.find((r) => r.name === 'Synthetic two' && r.template_key === 'pre_visit').body, '원장이 고친 합성 문구');
  const { rows: [forced] } = await client.query(
    "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'crm.sms_templates'::regclass");
  assert.equal(forced.relforcerowsecurity, true, 'RLS 강제를 다시 켠다');
  await client.end();
});

test('027: 기본 문구 그대로인 사후(횟수권) 양식만 "{메뉴} 관리" → "{메뉴}"로 고치고, 원장이 고친 문구는 그대로 둔다', async () => {
  const client = await databaseBefore('027', ['Synthetic one', 'Synthetic two']);
  await apply019(client);
  const { rows: [two] } = await client.query("SELECT id FROM crm.shop WHERE name = 'Synthetic two'");
  const edited = '[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 관리 받으시느라 고생하셨어요.';
  await client.query("UPDATE crm.sms_templates SET body = $2 WHERE shop_id = $1 AND template_key = 'post_session'", [two.id, edited]);
  const before = await client.query('SELECT shop_id, template_key, body, version FROM crm.sms_templates ORDER BY shop_id, template_key');
  await applyMigration(client, MIGRATION_027);
  await applyMigration(client, MIGRATION_027);
  const { rows } = await client.query(
    'SELECT s.name, t.template_key, t.body, t.version FROM crm.sms_templates t JOIN crm.shop s ON s.id = t.shop_id ORDER BY s.name, t.template_key');
  const one = rows.find((r) => r.name === 'Synthetic one' && r.template_key === 'post_session');
  assert.match(one.body, /오늘 \{메뉴\} 받으시느라/u);
  assert.doesNotMatch(one.body, /\{메뉴\} 관리/u);
  const old = before.rows.find((r) => r.shop_id !== two.id && r.template_key === 'post_session');
  assert.equal(one.body, old.body.replace('{메뉴} 관리 받으시느라', '{메뉴} 받으시느라'), '바뀐 곳은 "관리 " 한 군데뿐');
  assert.equal(one.version, old.version + 1, '열어 둔 화면이 409로 최신 문구를 받게 version이 오른다');
  assert.equal(rows.find((r) => r.name === 'Synthetic two' && r.template_key === 'post_session').body, edited);
  const untouched = rows.filter((r) => r.template_key !== 'post_session');
  const otherBodies = (list) => list.filter((r) => r.template_key !== 'post_session').map((r) => r.body).sort();
  assert.deepEqual(otherBodies(rows), otherBodies(before.rows));
  assert.ok(untouched.every((r) => r.version === 1), '다른 종류는 그대로');
  const { rows: [forced] } = await client.query(
    "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'crm.sms_templates'::regclass");
  assert.equal(forced.relforcerowsecurity, true, 'RLS 강제를 다시 켠다');
  await client.end();
});

test('세션이 없거나 위조면 401', async () => {
  for (const cookie of [null, ownerA.slice(0, -2) + 'xx']) {
    const [a, b] = [await list({ cookie }), await patch(randomUUID(), { body: '합성', version: 1 }, { cookie })];
    assert.deepEqual([a.status, a.body.code, b.status, b.body.code], [401, 'UNAUTHENTICATED', 401, 'UNAUTHENTICATED']);
  }
});

test('목록: 기본 4종을 명세 순서로, 모든 칸과 저장 본문 기준 바이트·SMS/LMS', async () => {
  const res = await list();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.items.map((t) => t.key), KEYS);
  for (const t of res.body.items) {
    assert.deepEqual(Object.keys(t).sort(), ['body', 'byteLength', 'id', 'key', 'messageType', 'updatedAt', 'version']);
    assert.equal(t.messageType, t.byteLength <= 90 ? 'SMS' : 'LMS');
    assert.equal(t.version, 1);
  }
  assert.equal(res.body.items.find((t) => t.key === 'post_session').messageType, 'LMS', '두 줄 기본 문구는 90바이트를 넘는다');
});

test('고치기: version이 오르고, 같은 키 재전송은 처음 응답 그대로, 같은 키에 다른 본문은 422', async () => {
  const before = await template('pre_visit');
  const key = randomUUID();
  const body = { body: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약이에요. {{주차}} 가능해요.', version: before.version };
  const saved = await patch(before.id, body, { key });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.body.body, saved.body.version, saved.body.key], [body.body, before.version + 1, 'pre_visit']);
  assert.ok(new Date(saved.body.updatedAt) >= new Date(before.updatedAt));
  const again = await patch(before.id, body, { key });
  assert.deepEqual([again.status, again.replayed, again.body], [200, 'true', saved.body]);
  const reused = await patch(before.id, { ...body, body: '다른 합성 문구' }, { key });
  assert.deepEqual([reused.status, reused.body.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
  assert.equal((await template('pre_visit')).version, before.version + 1, '한 번만 반영');
  const noKey = await patch(before.id, body, { key: null });
  assert.equal(noKey.status, 400);
});

test('다른 곳에서 먼저 고쳤으면 409 + 최신 양식(details.current)', async () => {
  const t = await template('post_general');
  assert.equal((await patch(t.id, { body: '합성 첫 저장', version: t.version })).status, 200);
  const stale = await patch(t.id, { body: '합성 늦은 저장', version: t.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'VERSION_CONFLICT');
  assert.deepEqual([stale.body.details.current.body, stale.body.details.current.version], ['합성 첫 저장', t.version + 1]);
});

test('보낼 수 없는 본문은 422 TEMPLATE_INVALID + 이유·위치(@bv/sms 그대로), 저장 안 됨', async () => {
  const general = await template('post_general');
  const cases = [
    ['post_general', '남은 횟수 {남은 횟수}', { reason: 'DISALLOWED_VARIABLE', variable: '남은 횟수', index: 6 }],
    ['post_general', '안녕 {고객이름}', { reason: 'UNKNOWN_VARIABLE', variable: '고객이름', index: 3 }],
    ['post_general', '감사해요😀', { reason: 'UNSUPPORTED_CHAR', index: 4 }],
    ['post_general', '{고객 이름', { reason: 'INVALID_BRACES', index: 0 }],
    ['post_general', '   ', { reason: 'EMPTY_BODY' }],
    ['post_general', '가'.repeat(1001), { reason: 'BODY_TOO_LONG', index: 1000, byteLength: 2002, maxBytes: 2000 }],
    ['pre_visit', '{오늘 차감 금액}', { reason: 'DISALLOWED_VARIABLE', variable: '오늘 차감 금액', index: 0 }],
  ];
  for (const [key, body, details] of cases) {
    const t = await template(key);
    const res = await patch(t.id, { body, version: t.version });
    assert.deepEqual([res.status, res.body.code, res.body.details], [422, 'TEMPLATE_INVALID', details], body.slice(0, 20));
  }
  assert.deepEqual(await template('post_general'), general, '거부된 요청은 아무것도 바꾸지 않는다');
});

test('90바이트까지 SMS, 91바이트부터 LMS, 횟수권 칸은 차감 횟수를 쓸 수 있다', async () => {
  const t = await template('post_session');
  // '{오늘 차감 횟수} ' = 중괄호·공백 4B + 한글 6자 12B = 17B
  const at90 = await patch(t.id, { body: '{오늘 차감 횟수} ' + 'A'.repeat(73), version: t.version });
  assert.deepEqual([at90.status, at90.body.byteLength, at90.body.messageType], [200, 90, 'SMS']);
  const res = await patch(t.id, { body: '{오늘 차감 횟수} ' + 'A'.repeat(74), version: at90.body.version });
  assert.deepEqual([res.status, res.body.byteLength, res.body.messageType], [200, 91, 'LMS']);
});

test('요청 형식: 다른 칸·version 없음은 422 VALIDATION_FAILED(종류는 못 바꾼다)', async () => {
  const t = await template('post_amount');
  const extra = await patch(t.id, { body: '합성', version: t.version, key: 'pre_visit' });
  assert.deepEqual([extra.status, extra.body.code, extra.body.details.fields], [422, 'VALIDATION_FAILED', [{ field: 'key', code: 'NOT_ALLOWED' }]]);
  const missing = await patch(t.id, { body: '합성' });
  assert.deepEqual([missing.status, missing.body.details.fields], [422, [{ field: 'version', code: 'REQUIRED' }]]);
  assert.equal((await template('post_amount')).version, t.version);
});

test('다른 매장 양식·없는 id·uuid 아닌 id는 404 TEMPLATE_NOT_FOUND, 다른 매장 것은 바뀌지 않는다', async () => {
  const theirs = await template('pre_visit', { cookie: ownerB });
  const cross = await patch(theirs.id, { body: '합성 침범', version: theirs.version });
  assert.deepEqual([cross.status, cross.body.code], [404, 'TEMPLATE_NOT_FOUND']);
  assert.deepEqual(await template('pre_visit', { cookie: ownerB }), theirs);
  for (const id of [randomUUID(), 'not-a-uuid']) {
    const res = await patch(id, { body: '합성', version: 1 });
    assert.deepEqual([res.status, res.body.code], [404, 'TEMPLATE_NOT_FOUND']);
  }
  const mine = (await list()).body.items.map((t) => t.id);
  assert.ok(!(await list({ cookie: ownerB })).body.items.some((t) => mine.includes(t.id)), '목록도 자기 매장 것만');
});
