require('reflect-metadata');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { AppAuthController } = require('../dist/app-auth/app-auth.controller.js');
const { DatabaseService } = require('../dist/database.service.js');
const { hashSessionToken } = require('../dist/owner-session.js');

// 앱 연결 코드 로그인(설계 35, M2-R8, D-134·D-140): 웹 원장이 코드 → 앱이 코드로 세션 → 같은 기기 다시 연결은 옛 세션만 끊는다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const controller = new AppAuthController(database);
const shops = [randomUUID(), randomUUID()];
const owners = [randomUUID(), randomUUID()];
const ORIGIN = 'https://example.test';
const settings = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: `${ORIGIN}/api/auth/kakao/callback`, BV_SESSION_SECRET: 'cd'.repeat(32),
};
const saved = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
const device = (installId, extra = {}) => ({ installId, edition: 'full', appVersion: '2.6.2', versionCode: 25, osRelease: '14', ...extra });
let address = 0;
// 테스트마다 다른 접속 주소를 써서 틀린 코드 잠금(서버 메모리)이 서로 섞이지 않게 한다.
const appRequest = () => ({ headers: { 'x-forwarded-for': `198.51.100.${(address += 1)}` }, socket: {} });

async function webRequest(index = 0) {
  const { token } = await database.createOwnerSession({ userId: owners[index], shopId: shops[index] }, 'web');
  return { headers: { cookie: `bv_session=${token}`, origin: ORIGIN } };
}
async function newCode(index = 0) {
  const response = await controller.createPairingCode(await webRequest(index));
  return response.data.appPairingCode;
}
const pair = async (code, installId) => (await controller.createAppSession(appRequest(), { code, ...device(installId) })).data.appSession;
const sessionRow = (token) => admin.query('SELECT * FROM crm.owner_session WHERE token_hash = $1', [hashSessionToken(token)]).then((r) => r.rows[0]);

before(async () => {
  Object.assign(process.env, settings);
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Pairing shop'), ($2, 'Pairing other shop')", shops);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $3), ($2, $4)', [...shops, ...owners]);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['inbound_contact', 'app_device', 'owner_session', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('웹 원장이 코드를 만들면 8자리·10분이고 DB에는 해시만 — 새로 만들면 옛 코드는 무효다', async () => {
  const first = await newCode();
  assert.match(first.code, /^[0-9]{8}$/);
  assert.ok(Math.abs(Date.parse(first.expiresAt) - Date.now() - 10 * 60_000) < 60_000);
  const { rows: [member] } = await admin.query('SELECT * FROM crm.shop_member WHERE shop_id = $1', [shops[0]]);
  assert.deepEqual(member.pairing_code_hash, createHash('sha256').update(first.code).digest());
  assert.equal(JSON.stringify(member).includes(first.code), false);

  const second = await newCode();
  await assert.rejects(pair(first.code, 'install-replaced-0001'), { status: 401, code: 'PAIRING_INVALID' });
  assert.ok(await pair(second.code, 'install-replaced-0001'));
});

test('다른 출처의 쿠키 요청은 코드를 만들지 못한다(403 INVALID_ORIGIN)', async () => {
  const request = await webRequest();
  request.headers.origin = 'https://evil.test';
  await assert.rejects(controller.createPairingCode(request), { status: 403, code: 'INVALID_ORIGIN' });
});

test('앱이 코드로 앱 세션(90일)과 기기 한 줄을 받는다 — 같은 코드는 두 번 못 쓴다', async () => {
  const { code } = await newCode();
  const session = await pair(code, 'install-first-000001');
  assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
  const stored = await sessionRow(session.token);
  assert.equal(stored.surface, 'app');
  assert.equal(stored.shop_id, shops[0]);
  assert.ok(Math.abs(stored.expires_at - Date.now() - 90 * 24 * 3600_000) < 60_000);
  const resolved = await database.resolveOwnerSession(session.token, 'app');
  assert.equal(resolved.shopId, shops[0]);
  assert.equal(await database.resolveOwnerSession(session.token, 'web'), null, '앱 토큰을 웹 쿠키로 쓰지 못한다');

  const { rows: [row] } = await admin.query('SELECT * FROM crm.app_device WHERE id = $1', [session.deviceId]);
  assert.deepEqual([row.shop_id, row.session_id, row.install_id, row.app_version, row.version_code, row.os_release],
    [shops[0], stored.id, 'install-first-000001', '2.6.2', 25, '14']);
  await assert.rejects(pair(code, 'install-first-000001'), { status: 401, code: 'PAIRING_INVALID' });
});

test('같은 기기(installId)로 다시 연결하면 그 기기의 옛 앱 세션만 끊긴다 — 다른 기기·웹 세션은 그대로(D-140)', async () => {
  const web = await webRequest();
  const old = await pair((await newCode()).code, 'install-again-000001');
  const other = await pair((await newCode()).code, 'install-other-000001');
  const renewed = await pair((await newCode()).code, 'install-again-000001');

  assert.equal(renewed.deviceId, old.deviceId, '같은 기기 줄을 고친다');
  assert.equal(await database.resolveOwnerSession(old.token, 'app'), null);
  assert.equal((await sessionRow(old.token)).revoke_reason, 'logout');
  assert.ok(await database.resolveOwnerSession(renewed.token, 'app'));
  assert.ok(await database.resolveOwnerSession(other.token, 'app'), '다른 기기는 살아 있다');
  assert.ok(await database.resolveOwnerSession(web.headers.cookie.split('=')[1], 'web'), '웹은 살아 있다');
  const { rows } = await admin.query('SELECT session_id, version FROM crm.app_device WHERE shop_id = $1 AND install_id = $2', [shops[0], 'install-again-000001']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, (await sessionRow(renewed.token)).id);
  assert.equal(rows[0].version, 2);
});

test('연결 중에 새 코드를 만들어 같은 기기로 또 연결해도 살아 있는 앱 세션은 하나다 — 코드 쓰기·세션·기기가 한 트랜잭션', async () => {
  const installId = 'install-race-0000001';
  const first = (await newCode()).code;
  const results = await Promise.allSettled([pair(first, installId), newCode().then(({ code }) => pair(code, installId))]);
  const tokens = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.token);
  assert.ok(tokens.length >= 1);
  const alive = [];
  for (const token of tokens) if (await database.resolveOwnerSession(token, 'app')) alive.push(token);
  assert.equal(alive.length, 1);
  const { rows: [row] } = await admin.query('SELECT session_id FROM crm.app_device WHERE shop_id = $1 AND install_id = $2', [shops[0], installId]);
  assert.equal(row.session_id, (await sessionRow(alive[0])).id);
});

test('매장마다 따로다 — 다른 매장 원장의 코드는 그 매장 세션만 연다', async () => {
  const session = await pair((await newCode(1)).code, 'install-shop-b-00001');
  assert.equal((await database.resolveOwnerSession(session.token, 'app')).shopId, shops[1]);
  const { rows } = await database.withShop(shops[0], (client) => client.query('SELECT id FROM crm.app_device WHERE id = $1', [session.deviceId]));
  assert.equal(rows.length, 0, '다른 매장에서는 그 기기가 안 보인다');
});

test('연결된 폰 목록: 코드를 만든 뒤에 연결한 것으로 보이고, 받은 연락 시각이 붙고, 끊으면 빠진다 — 다른 매장 폰은 안 보인다', async () => {
  const web = await webRequest(1);
  const list = async (request) => (await controller.listAppDevices(request)).data.appDevices;
  const { code, expiresAt } = await newCode(1);
  const madeAt = Date.parse(expiresAt) - 10 * 60_000;
  assert.equal((await list(web)).some((d) => Date.parse(d.connectedAt) >= madeAt), false, '코드를 쓰기 전');

  const session = await pair(code, 'install-status-00001');
  const found = async () => (await list(web)).find((d) => d.id === session.deviceId);
  const device = await found();
  assert.ok(Date.parse(device.connectedAt) >= madeAt, '이 코드로 연결했다고 알 수 있다');
  assert.ok(Date.parse(device.lastSeenAt) >= Date.parse(device.connectedAt));
  assert.deepEqual([device.appVersion, device.lastContactReceivedAt], ['2.6.2', null]);
  assert.equal((await list(await webRequest(0))).some((d) => d.id === session.deviceId), false, '다른 매장');

  const { rows: [contact] } = await admin.query(`
    INSERT INTO crm.inbound_contact (shop_id, session_id, client_contact_id, channel, occurred_at, raw_text)
    VALUES ($1, $2, 'status-1', 'sms', clock_timestamp() - interval '1 day', '합성 문자') RETURNING received_at`,
  [shops[1], (await sessionRow(session.token)).id]);
  assert.equal((await found()).lastContactReceivedAt, contact.received_at.toISOString(), '보낸 때가 아니라 서버가 받은 때');

  await admin.query("UPDATE crm.owner_session SET revoked_at = clock_timestamp(), revoke_reason = 'logout_all' WHERE token_hash = $1", [hashSessionToken(session.token)]);
  assert.equal(await found(), undefined);
});

test('형식이 틀린 요청(꼬리표 붙은 판)은 422이고 코드를 쓰지 않는다 — 고쳐 보내면 같은 코드로 연결된다', async () => {
  const { code } = await newCode();
  await assert.rejects(
    controller.createAppSession(appRequest(), { code, ...device('install-format-00001', { appVersion: '2.6.2-p1' }) }),
    { status: 422, code: 'VALIDATION_FAILED' });
  assert.ok(await pair(code, 'install-format-00001'));
});
