require('reflect-metadata');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// v2.6.2 A0-2(057): 앱 기기·앱 연결 코드·메뉴 별칭. 합성 자료만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const owners = [randomUUID(), randomUUID()];
const sessions = {};

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Device shop'), ($2, 'Device other shop')", shops);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $3), ($2, $4)', [...shops, ...owners]);
  sessions[shop] = (await database.createOwnerSession({ userId: owners[0], shopId: shop }, 'app')).sessionId;
  sessions[otherShop] = (await database.createOwnerSession({ userId: owners[1], shopId: otherShop }, 'app')).sessionId;
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['app_device', 'menu', 'owner_session', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const sha = (text) => createHash('sha256').update(text).digest();
const installId = () => randomUUID().replaceAll('-', '');
const addDevice = (client, shopId, values = {}) => client.query(
  `INSERT INTO crm.app_device (shop_id, session_id, install_id, edition, app_version, version_code, os_release)
   VALUES ($1, $2, $3, 'full', '2.6.2', 25, '15') RETURNING *`,
  [shopId, values.sessionId ?? sessions[shopId], values.installId ?? installId()]).then((r) => r.rows[0]);
const asRole = async (role, fn) => {
  await admin.query('BEGIN');
  try {
    await admin.query(`SET LOCAL ROLE ${role}`);
    const result = await fn(admin);
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
};
const redeem = (code) => asRole('bv_provision', (c) => c.query('SELECT * FROM crm.redeem_app_pairing_code($1)', [sha(code)]))
  .then((r) => r.rows);
const setCode = (code, minutes = 10, shopId = shop) => database.withShop(shopId, (client) => client.query(
  `UPDATE crm.shop_member SET pairing_code_hash = $2, pairing_expires_at = now() + make_interval(mins => $3) WHERE shop_id = $1`,
  [shopId, sha(code), minutes]));

test('앱 서버는 기기를 연결하고 생존 신호·채팅+ 상태·진단 건수를 고친다 — 지우지는 못한다', async () => {
  await database.withShop(shop, async (client) => {
    const device = await addDevice(client, shop);
    assert.equal(device.rcs_store_state, 'unknown');
    const { rows: [updated] } = await client.query(
      `UPDATE crm.app_device SET heartbeat_at = now(), heartbeat = $2, rcs_store_state = 'locked', rcs_fallback_state = 'guide_shown',
         capture_daily = $3, version = version + 1 WHERE id = $1 RETURNING rcs_store_state, heartbeat, version`,
      [device.id, { outboxBacklog: 0, notificationListenerEnabled: true },
        { '2026-12-12': { 'capture.rcs:store_locked': { seen: 3, dropped: 3, sent: 0 } } }]);
    assert.equal(updated.rcs_store_state, 'locked');
    assert.equal(updated.heartbeat.outboxBacklog, 0);
    assert.equal(updated.version, 2);
    await assert.rejects(client.query('DELETE FROM crm.app_device WHERE id = $1', [device.id]), { code: '42501' });
  });
});

test('진단 칸에는 영문 코드·숫자만 — 손님 글·번호·배열은 DB가 거절한다', async () => {
  await database.withShop(shop, async (client) => {
    const device = await addDevice(client, shop);
    const save = (column, value) => client.query('SAVEPOINT s').then(() => client.query(
      `UPDATE crm.app_device SET ${column} = $2 WHERE id = $1`, [device.id, value]))
      .then(() => client.query('RELEASE SAVEPOINT s'), async (error) => { await client.query('ROLLBACK TO SAVEPOINT s'); throw error; });
    await save('heartbeat', { appVersion: '2.6.2', lastNotificationAt: '2026-12-12T01:02:03.000Z', smsInbox: { lastError: null, received24h: 4 } });
    for (const bad of [{ lastError: '합성 손님 문의 본문' }, { note: '01055556666' }, { list: [1, 2] }, { '이름': 1 }]) {
      await assert.rejects(save('heartbeat', bad), { code: '23514' });
    }
    await assert.rejects(save('capture_daily', { '2026-12-12': { 'capture.sms:dropped': { seen: 1, body: '합성 본문' } } }), { code: '23514' });
  });
});

test('앱 연결 코드 기한은 10분을 넘게 적지 못한다', async () => {
  await assert.rejects(setCode('LONGCODE', 60 * 24 * 7), { code: '42501' });
  await setCode('SHORTCDE', 10);
  await setCode('CLEARED1', 10);
  await database.withShop(shop, (client) => client.query(
    'UPDATE crm.shop_member SET pairing_code_hash = NULL, pairing_expires_at = NULL WHERE shop_id = $1', [shop]));
});

test('같은 매장에서 같은 설치 id는 한 기기, 다른 매장의 세션으로는 연결하지 못한다', async () => {
  const id = installId();
  await database.withShop(shop, (client) => addDevice(client, shop, { installId: id }));
  await assert.rejects(database.withShop(shop, (client) => addDevice(client, shop, { installId: id })), { code: '23505' });
  await assert.rejects(database.withShop(shop, (client) => addDevice(client, shop, { sessionId: sessions[otherShop] })), { code: '23503' });
  await assert.rejects(database.withShop(shop, (client) => addDevice(client, shop, { installId: 'short' })), { code: '23514' });
});

test('다른 매장 기기는 보이지 않는다', async () => {
  const mine = await database.withShop(shop, (client) => addDevice(client, shop));
  const seen = await database.withShop(otherShop, (client) => client.query('SELECT id FROM crm.app_device WHERE id = $1', [mine.id]));
  assert.equal(seen.rowCount, 0);
});

test('앱 연결 코드: 원장 세션이 만들고 해시는 읽지 못하며, 코드는 한 번만 앱 세션으로 바뀐다', async () => {
  await setCode('AB12CD34');
  await assert.rejects(
    database.withShop(shop, (client) => client.query('SELECT pairing_code_hash FROM crm.shop_member')), { code: '42501' });
  const { rows: [live] } = await database.withShop(shop, (client) => client.query('SELECT pairing_expires_at FROM crm.shop_member'));
  assert.ok(live.pairing_expires_at);
  assert.deepEqual(await redeem('AB12CD34'), [{ owner_shop_id: shop, owner_user_id: owners[0] }]);
  assert.deepEqual(await redeem('AB12CD34'), [], '두 번째는 없다');
  const { rows: [after] } = await admin.query('SELECT pairing_code_hash, pairing_expires_at FROM crm.shop_member WHERE shop_id = $1', [shop]);
  assert.deepEqual(after, { pairing_code_hash: null, pairing_expires_at: null });
});

test('앱 연결 코드: 지난 코드·틀린 코드·잘못된 길이는 아무 매장도 돌려주지 않고, 앱 서버는 교환 함수를 못 부른다', async () => {
  await setCode('EXPIRED1', -1);
  assert.deepEqual(await redeem('EXPIRED1'), []);
  assert.deepEqual(await redeem('NOSUCH99'), []);
  const short = await asRole('bv_provision', (c) => c.query("SELECT * FROM crm.redeem_app_pairing_code('\\x00'::bytea)"));
  assert.equal(short.rowCount, 0);
  // 067: API 서버(bv_app)도 코드를 바꾼다(#298). 지난 코드는 bv_app으로 불러도 아무 줄도 없다.
  const viaApp = await database.withShop(shop, (client) => client.query('SELECT * FROM crm.redeem_app_pairing_code($1)', [sha('EXPIRED1')]));
  assert.equal(viaApp.rowCount, 0);
  await admin.query('UPDATE crm.shop_member SET pairing_code_hash = NULL, pairing_expires_at = NULL WHERE shop_id = $1', [shop]);
});

test('메뉴 별칭: 한 매장 안에서 별칭 하나는 메뉴 하나에만 — 다른 매장은 따로, 띄어쓰기 든 별칭은 거절', async () => {
  const addMenu = (shopId, name, aliases) => database.withShop(shopId, (client) => client.query(
    'INSERT INTO crm.menu (shop_id, name, aliases) VALUES ($1, $2, $3) RETURNING id, aliases', [shopId, name, aliases])
    .then((r) => r.rows[0]));
  const first = await addMenu(shop, '합성 윤곽', ['윤곽관리', '윤곽']);
  assert.deepEqual(first.aliases, ['윤곽관리', '윤곽']);
  await assert.rejects(addMenu(shop, '합성 리프팅', ['윤곽']), { code: '23505', constraint: 'menu_aliases_unique' });
  await addMenu(otherShop, '합성 윤곽', ['윤곽']);
  await assert.rejects(addMenu(shop, '합성 수분', ['수분 관리']), { code: '23514', constraint: 'menu_aliases_shape' });
  await assert.rejects(addMenu(shop, '합성 수분', ['수분', '수분']), { code: '23505', constraint: 'menu_aliases_unique' });
  const second = await addMenu(shop, '합성 진정', []);
  await assert.rejects(database.withShop(shop, (client) => client.query(
    "UPDATE crm.menu SET aliases = ARRAY['윤곽관리'] WHERE id = $1", [second.id])), { code: '23505' });
  await database.withShop(shop, (client) => client.query("UPDATE crm.menu SET aliases = ARRAY['진정'] WHERE id = $1", [second.id]));
});
