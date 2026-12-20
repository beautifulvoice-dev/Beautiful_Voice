// 대표 횟수권 바꾸기·횟수권 지우기(rev.3.1 §4.3.1·§4.3.2, M6-R14·ST-M6-28) — 실제 PostgreSQL + Nest 앱. 합성 데이터만(절대 규칙 8).
// 대표는 고객당 하나. 지우기는 행을 숨김(is_active = false)으로 남기고, 지움 표시하지 않은 거래가 있으면 막는다. 지갑 거래는 건드리지 않는다.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { DatabaseService } = require('../dist/database.service.js');
const { signCookie } = require('../dist/owner-session.js');
const { WalletController } = require('../dist/wallet/wallet.controller.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const [owner, otherOwner] = [randomUUID(), randomUUID()];
const secret = 'ab'.repeat(32);
const authEnv = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: secret,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(authEnv).map((key) => [key, process.env[key]]));
const cookieOf = (user, shopId) => 'bv_session=' + signCookie(Buffer.from(secret, 'hex'), 'owner-session', `${user}:${shopId}`, 600);
let app;
let base;

before(async () => {
  for (const [key, value] of Object.entries(authEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Pass shop'), ($2, 'Pass other shop')", shops);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shop, owner, otherShop, otherOwner]);
  class TestModule {}
  Module({ controllers: [WalletController], providers: [DatabaseService, WalletService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  try {
    await app?.close();
    await database.onModuleDestroy();
    for (const table of ['event_log', 'wallet_entry', 'customer_pass', 'customer', 'idempotency_key', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

async function call(method, path, { cookie = cookieOf(owner, shop), body, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json(), replayed: res.headers.get('idempotent-replayed') };
}
const patch = (customerId, passId, body, opts) => call('PATCH', `/api/customers/${customerId}/wallet/passes/${passId}`, { body, ...opts });
const summary = async (customerId) => (await call('GET', `/api/customers/${customerId}/wallet`)).body.data.wallet.passes;
const failure = (res) => [res.status, res.body.error.code, res.body.error.details.fields?.map((f) => `${f.field}:${f.code}`).join()];
const inShop = (run) => database.withShop(shop, run);
const issue = (customerId, name, sessions, isPrimary = false) =>
  inShop((tx) => wallet.issuePass(tx, shop, { customerId, name, menuId: null, sessions, isPrimary }));
const record = (customerId, passId, label, value) =>
  inShop((tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'sessions', passId, label, value }));
const entriesOf = async (passId) => (await admin.query(
  'SELECT id, version FROM crm.wallet_entry WHERE pass_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [passId])).rows;
const voidAll = async (customerId, passId) => {
  for (const { id, version } of await entriesOf(passId)) {
    await inShop((tx) => wallet.patchEntry(tx, shop, { userId: owner, channel: 'web_manual' }, customerId, id, { version, voided: true }));
  }
};
const logs = async (passId) => (await admin.query(`SELECT event_type, result_code, actor, channel, target_kind, target_id
  FROM crm.event_log WHERE trace_id = $1 AND event_type LIKE 'wallet.pass%' ORDER BY recorded_at, id`, [passId])).rows;

let customerCount = 0;
async function customer() {
  const id = randomUUID();
  customerCount += 1;
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, 'Synthetic', $3, 'web_manual')",
    [id, shop, `010000008${String(customerCount).padStart(2, '0')}`]);
  return id;
}

test('대표 바꾸기: 고른 횟수권이 대표가 되고 지금 대표는 같은 저장에서 내려간다. 이미 대표면 그대로 200', async () => {
  const customerId = await customer();
  const first = await issue(customerId, '합성 A 5회권', 5, true);
  const second = await issue(customerId, '합성 B 3회권', 3);
  const res = await patch(customerId, second.id, { version: second.version, isPrimary: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.success, res.body.data.pass.id, res.body.data.pass.isPrimary, res.body.data.pass.remainingSessions],
    [true, second.id, true, 3]);
  assert.ok(!('customerId' in res.body.data.pass), '경로에 있는 고객은 다시 싣지 않는다');
  // 요약은 대표 먼저.
  assert.deepEqual((await summary(customerId)).map((p) => [p.id, p.isPrimary]), [[second.id, true], [first.id, false]]);
  assert.deepEqual(await logs(second.id), [{
    event_type: 'wallet.pass_primary_set', result_code: 'set', actor: 'owner', channel: 'web_manual', target_kind: 'customer', target_id: customerId,
  }]);

  const version = res.body.data.pass.version;
  const same = await patch(customerId, second.id, { version, isPrimary: true });
  assert.deepEqual([same.status, same.body.data.pass.version], [200, version]);
  assert.equal((await logs(second.id)).length, 1, '바뀐 것이 없으면 남기지 않는다');
});

test('지우기: 지움 표시하지 않은 거래가 남은 횟수권은 다 써서 0회여도 409 PASS_IN_USE — 거래·횟수권 모두 그대로', async () => {
  const customerId = await customer();
  const pass = await issue(customerId, '합성 다 쓴 2회권', 2, true);
  await record(customerId, pass.id, 'deduct', 2);
  const res = await patch(customerId, pass.id, { version: pass.version, active: false });
  assert.deepEqual(failure(res).slice(0, 2), [409, 'PASS_IN_USE']);
  assert.equal(res.body.error.message, '거래가 남은 횟수권은 지울 수 없어요.');
  assert.deepEqual((await summary(customerId)).map((p) => [p.id, p.remainingSessions, p.isPrimary]), [[pass.id, 0, true]]);
  assert.equal((await entriesOf(pass.id)).length, 2);
  assert.deepEqual(await logs(pass.id), []);
});

test('지우기: 거래를 모두 지움 표시한 대표 횟수권은 숨김으로 남고, 남은 것 중 먼저 발급된 횟수권이 대표가 된다', async () => {
  const customerId = await customer();
  const wrong = await issue(customerId, '합성 잘못 넣은 10회권', 10, true);
  const older = await issue(customerId, '합성 C 4회권', 4);
  const newer = await issue(customerId, '합성 D 6회권', 6);
  await voidAll(customerId, wrong.id);
  const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.customer_pass WHERE id = $1', [wrong.id]);
  const res = await patch(customerId, wrong.id, { version, active: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.data.pass.isPrimary, res.body.data.pass.remainingSessions], [false, 0]);
  assert.deepEqual((await summary(customerId)).map((p) => [p.id, p.isPrimary]), [[older.id, true], [newer.id, false]]);
  // 행은 지우지 않는다 — 지움 표시한 거래가 여전히 이 횟수권을 가리킨다.
  const { rows: [row] } = await admin.query(
    `SELECT p.is_active, p.is_primary, (SELECT count(*)::int FROM crm.wallet_entry e WHERE e.pass_id = p.id) AS tombstones
       FROM crm.customer_pass p WHERE p.id = $1`, [wrong.id]);
  assert.deepEqual(row, { is_active: false, is_primary: false, tombstones: 1 });
  assert.deepEqual((await logs(wrong.id)).map((l) => [l.event_type, l.result_code, l.target_id]), [['wallet.pass_hidden', 'hidden', customerId]]);

  // 지운 횟수권은 다시 바꿀 수 없고(404), 새 거래도 남지 않는다(422).
  assert.deepEqual(failure(await patch(customerId, wrong.id, { version: version + 1, isPrimary: true })).slice(0, 2), [404, 'NOT_FOUND']);
  await assert.rejects(record(customerId, wrong.id, 'payment', 1), (error) => error.status === 422);
});

test('지우기: 거래가 하나도 없는 횟수권(장부 0회 이관)은 바로 숨긴다 — 대표가 아니면 대표는 그대로', async () => {
  const customerId = await customer();
  const kept = await issue(customerId, '합성 E 8회권', 8, true);
  const empty = await inShop((tx) => wallet.importPass(tx, shop, { customerId, name: '합성 장부 0회권', menuId: null, remaining: 0 }));
  assert.deepEqual([empty.isPrimary, empty.remainingSessions], [false, 0]);
  const res = await patch(customerId, empty.id, { version: empty.version, active: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual((await summary(customerId)).map((p) => [p.id, p.isPrimary]), [[kept.id, true]]);
});

test('낡은 버전 409, 다른 매장·다른 고객·없는 횟수권 404, 본문 오류 422, 같은 멱등키는 같은 응답', async () => {
  const [customerId, stranger] = [await customer(), await customer()];
  await issue(customerId, '합성 F 2회권', 2, true);
  const pass = await issue(customerId, '합성 G 2회권', 2);
  const stale = await patch(customerId, pass.id, { version: pass.version + 3, isPrimary: true });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.details], [409, 'VERSION_CONFLICT', { currentVersion: pass.version }]);
  for (const res of [
    await patch(stranger, pass.id, { version: pass.version, isPrimary: true }),
    await patch(customerId, pass.id, { version: pass.version, isPrimary: true }, { cookie: cookieOf(otherOwner, otherShop) }),
    await patch(customerId, randomUUID(), { version: 1, isPrimary: true }),
    await patch(customerId, 'not-a-uuid', { version: 1, isPrimary: true }),
  ]) assert.deepEqual(failure(res).slice(0, 2), [404, 'NOT_FOUND']);
  assert.deepEqual(failure(await patch(customerId, pass.id, { version: pass.version, isPrimary: true, active: false })),
    [422, 'VALIDATION_FAILED', 'active:MUST_BE_EMPTY']);
  assert.deepEqual(failure(await patch(customerId, pass.id, { version: pass.version, isPrimary: false })),
    [422, 'VALIDATION_FAILED', 'isPrimary:INVALID_VALUE']);

  const key = randomUUID();
  const first = await patch(customerId, pass.id, { version: pass.version, isPrimary: true }, { key });
  const replay = await patch(customerId, pass.id, { version: pass.version, isPrimary: true }, { key });
  assert.deepEqual([first.status, replay.status, replay.replayed, replay.body], [200, 200, 'true', first.body]);
  assert.equal((await logs(pass.id)).length, 1);
});
