require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { hashSessionToken } = require('../dist/owner-session.js');

// S03 로그인 세션(M2-R8·R10, D-134·D-140·D-141): 기기마다 한 줄, 토큰은 해시만, 앱은 쓸 때마다 90일 연장, 모든 기기 로그아웃.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const owners = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const owner = { userId: owners[0], shopId: shop };
const otherOwner = { userId: owners[1], shopId: otherShop };
const DAY = 24 * 60 * 60 * 1000;

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S03 shop'), ($2, 'S03 other shop')", shops);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $3), ($2, $4)', [...shops, ...owners]);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['owner_session', 'sms_templates', 'shop_settings', 'user_membership']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const row = (sessionId) => admin.query('SELECT * FROM crm.owner_session WHERE id = $1', [sessionId]).then((r) => r.rows[0]);
const age = (sessionId, days) => admin.query(
  "UPDATE crm.owner_session SET created_at = created_at - make_interval(days => $2), last_used_at = last_used_at - make_interval(days => $2) WHERE id = $1",
  [sessionId, days]);

test('로그인하면 세션 한 줄이 생기고 DB에는 토큰 해시만 남는다 — 같은 토큰으로 원장·매장·종류를 다시 찾는다', async () => {
  const created = await database.createOwnerSession(owner, 'app');
  assert.match(created.token, /^[A-Za-z0-9_-]{43}$/);
  const stored = await row(created.sessionId);
  assert.deepEqual(stored.token_hash, hashSessionToken(created.token));
  assert.equal(JSON.stringify(stored).includes(created.token), false);
  assert.equal(stored.surface, 'app');
  assert.ok(Math.abs(stored.expires_at - Date.now() - 90 * DAY) < 60_000, '앱은 90일');

  const resolved = await database.resolveOwnerSession(created.token, 'app');
  assert.deepEqual({ ...resolved, expiresAt: undefined }, {
    sessionId: created.sessionId, userId: owner.userId, shopId: shop, surface: 'app', expiresAt: undefined,
  });

  const web = await database.createOwnerSession(owner, 'web');
  assert.ok(Math.abs((await row(web.sessionId)).expires_at - Date.now() - 30 * DAY) < 60_000, '웹은 30일');
});

test('세션 종류가 다르면 null이고 사용 기록·연장도 남기지 않는다 — 앱 토큰을 쿠키로 쓰는 경우', async () => {
  const { token, sessionId } = await database.createOwnerSession(owner, 'app');
  await admin.query("UPDATE crm.owner_session SET last_used_at = last_used_at - interval '2 days' WHERE id = $1", [sessionId]);
  const before = await row(sessionId);
  assert.equal(await database.resolveOwnerSession(token, 'web'), null);
  assert.deepEqual(await row(sessionId), before);
});

test('모르는 토큰·형식이 틀린 토큰은 null', async () => {
  assert.equal(await database.resolveOwnerSession('A'.repeat(43), 'app'), null);
  assert.equal(await database.resolveOwnerSession('not-a-token', 'app'), null);
  assert.equal(await database.resolveOwnerSession('', 'app'), null);
});

test('앱은 쓸 때마다 마지막 사용 뒤 90일로 늘어난다(D-134·D-141) — 쓰기는 하루에 한 번', async () => {
  const { token, sessionId } = await database.createOwnerSession(owner, 'app');
  const first = await row(sessionId);
  await database.resolveOwnerSession(token, 'app');
  assert.deepEqual((await row(sessionId)).last_used_at, first.last_used_at, '하루 안 사용은 다시 쓰지 않는다');

  await age(sessionId, 80);
  await admin.query("UPDATE crm.owner_session SET expires_at = clock_timestamp() + interval '10 days' WHERE id = $1", [sessionId]);
  const resolved = await database.resolveOwnerSession(token, 'app');
  const touched = await row(sessionId);
  assert.ok(Math.abs(touched.expires_at - Date.now() - 90 * DAY) < 60_000, '80일 묵은 앱 세션이 다시 90일');
  assert.ok(Date.now() - touched.last_used_at < 60_000);
  assert.deepEqual(resolved.expiresAt, touched.expires_at);
});

test('웹은 사용해도 만료가 늘지 않는다(로그인 뒤 30일) — 마지막 사용 시각만 남긴다', async () => {
  const { token, sessionId } = await database.createOwnerSession(owner, 'web');
  await age(sessionId, 2);
  const before = await row(sessionId);
  await database.resolveOwnerSession(token, 'web');
  const after = await row(sessionId);
  assert.deepEqual(after.expires_at, before.expires_at);
  assert.ok(after.last_used_at > before.last_used_at);
});

test('만료된 세션은 null — 연장도 하지 않는다', async () => {
  const { token, sessionId } = await database.createOwnerSession(owner, 'app');
  await age(sessionId, 100);
  await admin.query("UPDATE crm.owner_session SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [sessionId]);
  assert.equal(await database.resolveOwnerSession(token, 'app'), null);
  assert.ok((await row(sessionId)).expires_at < new Date());
});

test('이 기기 로그아웃은 그 세션만 끊고, 다른 기기는 그대로다(D-140)', async () => {
  const phone = await database.createOwnerSession(owner, 'app');
  const laptop = await database.createOwnerSession(owner, 'web');
  assert.equal(await database.revokeOwnerSession(shop, phone.sessionId), true);
  assert.equal(await database.revokeOwnerSession(shop, phone.sessionId), false, '두 번째는 바꿀 게 없다');
  assert.equal(await database.resolveOwnerSession(phone.token, 'app'), null);
  assert.equal((await database.resolveOwnerSession(laptop.token, 'web')).sessionId, laptop.sessionId);
  assert.equal((await row(phone.sessionId)).revoke_reason, 'logout');
});

test('모든 기기 로그아웃은 그 매장의 웹·앱 세션을 90일 안이어도 즉시 끊고, 다른 매장은 건드리지 않는다(ST-M2-34)', async () => {
  const sessions = [await database.createOwnerSession(owner, 'app'), await database.createOwnerSession(owner, 'web')];
  const other = await database.createOwnerSession(otherOwner, 'app');
  assert.ok(await database.revokeShopOwnerSessions(shop) >= 2);
  for (const session of sessions) {
    assert.equal(await database.resolveOwnerSession(session.token, session === sessions[1] ? 'web' : 'app'), null);
    assert.equal((await row(session.sessionId)).revoke_reason, 'logout_all');
  }
  assert.equal((await database.resolveOwnerSession(other.token, 'app')).shopId, otherShop);
  assert.equal(await database.revokeShopOwnerSessions(shop), 0, '이미 끊긴 세션은 다시 세지 않는다');
});

test('원장이 더는 그 매장 소속이 아니면 살아 있는 세션도 null', async () => {
  const leaving = { userId: randomUUID(), shopId: randomUUID() };
  shops.push(leaving.shopId);
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S03 leaving shop')", [leaving.shopId]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2)', [leaving.shopId, leaving.userId]);
  const { token } = await database.createOwnerSession(leaving, 'app');
  assert.equal((await database.resolveOwnerSession(token, 'app')).userId, leaving.userId);
  await admin.query('UPDATE crm.user_membership SET user_id = $2 WHERE shop_id = $1', [leaving.shopId, randomUUID()]);
  assert.equal(await database.resolveOwnerSession(token, 'app'), null);
});

test('매장 격리: 앱 역할은 다른 매장 세션을 읽거나 끊지 못하고, 다른 매장 세션을 만들지도 못한다', async () => {
  const other = await database.createOwnerSession(otherOwner, 'app');
  const seen = await database.withShop(shop, (client) => client.query('SELECT id FROM crm.owner_session WHERE id = $1', [other.sessionId]));
  assert.equal(seen.rowCount, 0);
  assert.equal(await database.revokeOwnerSession(shop, other.sessionId), false);
  assert.equal((await database.resolveOwnerSession(other.token, 'app')).sessionId, other.sessionId);
  await assert.rejects(database.withShop(shop, (client) => client.query(`
    INSERT INTO crm.owner_session (shop_id, user_id, surface, token_hash, expires_at)
    VALUES ($1, $2, 'app', $3, now() + interval '1 day')`, [otherShop, otherOwner.userId, hashSessionToken('B'.repeat(43))])),
  /row-level security/);
  // 매장이 정해지기 전에는 해시가 같은 한 줄만 보인다 — 해시 없이는 아무것도 안 보인다.
  const blind = await database.withShop(shop, async (client) => {
    await client.query("SELECT set_config('app.shop_id', '', true)");
    return client.query('SELECT id FROM crm.owner_session');
  });
  assert.equal(blind.rowCount, 0);
});

test('앱 역할은 세션을 지우거나 토큰 해시·원장·매장을 고칠 수 없다', async () => {
  const { sessionId } = await database.createOwnerSession(owner, 'app');
  await assert.rejects(database.withShop(shop, (client) => client.query('DELETE FROM crm.owner_session WHERE id = $1', [sessionId])),
    /permission denied/);
  await assert.rejects(database.withShop(shop, (client) => client.query(
    'UPDATE crm.owner_session SET user_id = $2 WHERE id = $1', [sessionId, randomUUID()])), /permission denied/);
});
