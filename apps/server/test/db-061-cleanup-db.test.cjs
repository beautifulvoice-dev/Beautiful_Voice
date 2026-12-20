require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// 061: 근거 알림 말소 보호·app_device 판 올리기·개인정보 삭제 요청(batch_job). 합성 자료만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const owner = randomUUID();

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'061 shop'),($2,'061 other')", shops);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2)', [shop, owner]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'batch_job', 'app_device', 'owner_session', 'appointment', 'inbound_contact', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const asRole = async (role, shopId, fn) => {
  await admin.query('BEGIN');
  try {
    await admin.query(`SET LOCAL ROLE ${role}`);
    if (shopId) await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const result = await fn(admin);
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
};
const request = (values = {}, shopId = shop) => db.withShop(shopId, (client) => client.query(
  `INSERT INTO crm.batch_job (shop_id, kind, dedupe_key, status, created_by, request)
   VALUES ($1, 'privacy_deletion', $2, $3, $4, $5) RETURNING *`,
  [shopId, values.key ?? randomUUID(), values.status ?? 'received', owner,
    values.request ?? { scope: 'contact', targetId: randomUUID(), reasonCode: 'customer_asked' }]).then((r) => r.rows[0]));

test('네이버 자동 등록 예약의 근거 알림은 말소하지 않는다', async () => {
  const { rows: [contact] } = await db.withShop(shop, (client) => client.query(
    `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
     VALUES ($1, $2, 'naver', now(), '합성님 예약 확정') RETURNING id`, [shop, randomUUID()]));
  await db.withShop(shop, (client) => client.query(
    `INSERT INTO crm.appointment (shop_id, start_at, duration_min, created_source, guest_name, naver_booking_key,
       auto_applied_at, auto_applied_contact_id) VALUES ($1, '2027-02-01T03:00:00Z', 60, 'naver', '합성님', $2, now(), $3)`,
    [shop, randomBytes(32), contact.id]));
  const { rows: [r] } = await asRole('bv_system', null, (c) => c.query(
    "SELECT crm.erase_inbound_contact($1, $2, 'retention.judged_72h') AS erased", [shop, contact.id]));
  assert.equal(r.erased, false);
});

test('app_device의 판은 DB가 올리고, 앱 서버는 판 칸을 직접 쓰지 못한다', async () => {
  const { sessionId } = await db.createOwnerSession({ userId: owner, shopId: shop }, 'app');
  await db.withShop(shop, async (client) => {
    const { rows: [device] } = await client.query(
      `INSERT INTO crm.app_device (shop_id, session_id, install_id, edition, app_version, version_code)
       VALUES ($1, $2, $3, 'full', '2.6.2', 25) RETURNING id, version`, [shop, sessionId, randomUUID().replaceAll('-', '')]);
    const { rows: [updated] } = await client.query(
      "UPDATE crm.app_device SET rcs_store_state = 'readable' WHERE id = $1 RETURNING version", [device.id]);
    assert.equal(updated.version, device.version + 1);
  });
  await assert.rejects(db.withShop(shop, (client) => client.query('UPDATE crm.app_device SET version = 9')), { code: '42501' });
});

test('삭제 요청: 원장은 받음 상태로만 넣고, 같은 대상의 열린 요청은 하나, 같은 열쇠는 한 건', async () => {
  const targetId = randomUUID();
  await request({ key: 'k-1', request: { scope: 'customer', targetId } });
  await assert.rejects(request({ key: 'k-2', request: { scope: 'customer', targetId } }), { code: '23505' });
  await assert.rejects(request({ key: 'k-1' }), { code: '23505' });
  await assert.rejects(request({ status: 'done' }), /row-level security/);
  await assert.rejects(request({ request: { scope: 'shop', targetId } }), { code: '23514' });
  await assert.rejects(request({ request: { scope: 'contact', targetId, name: '합성' } }), { code: '23514' });
  await request({ request: { scope: 'shop', targetId: null, reasonCode: 'leaving_service' } });
});

test('삭제 요청: 배경 작업이 상태를 넘기고 끝난 시각을 남긴다 — 원장은 상태를 못 바꾸고 요청 내용은 고정', async () => {
  const created = await request();
  const moved = await db.withShop(shop, (client) => client.query(
    "UPDATE crm.batch_job SET status = 'done' WHERE id = $1", [created.id]));
  assert.equal(moved.rowCount, 0, '원장 고치기는 일괄 승인 작업만');
  const { rows: open } = await asRole('bv_system', null, (c) => c.query(
    "SELECT id FROM crm.batch_job WHERE kind = 'privacy_deletion' AND id = $1", [created.id]));
  assert.equal(open.length, 1, '열린 요청은 매장 범위 없이 찾는다');
  await asRole('bv_system', shop, async (c) => {
    await c.query("UPDATE crm.batch_job SET status = 'in_progress' WHERE id = $1", [created.id]);
    await c.query("UPDATE crm.batch_job SET status = 'done', finished_at = now(), result = '{\"erasedContacts\": 3}' WHERE id = $1",
      [created.id]);
  });
  await assert.rejects(admin.query(`UPDATE crm.batch_job SET request = '{"scope":"shop"}' WHERE id = $1`, [created.id]),
    { code: '23514', constraint: 'batch_job_request_final' });
  const untouched = await asRole('bv_system', shop, (c) => c.query("UPDATE crm.batch_job SET status = 'done' WHERE kind = 'completion'"));
  assert.equal(untouched.rowCount, 0, '다른 종류는 배경 작업이 못 고친다');
  const other = await db.withShop(otherShop, (client) => client.query('SELECT id FROM crm.batch_job WHERE id = $1', [created.id]));
  assert.equal(other.rowCount, 0);
});

test('말소와 근거 예약 넣기가 겹치면 넣기가 말소를 기다렸다가 거절된다', async () => {
  const { rows: [contact] } = await db.withShop(shop, (client) => client.query(
    `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
     VALUES ($1, $2, 'naver', now(), '합성님 예약 확정') RETURNING id`, [shop, randomUUID()]));
  const eraser = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await eraser.connect();
  try {
    await eraser.query('BEGIN');
    await eraser.query('SET LOCAL ROLE bv_system');
    const { rows: [r] } = await eraser.query("SELECT crm.erase_inbound_contact($1, $2, 'retention.judged_72h') AS erased", [shop, contact.id]);
    assert.equal(r.erased, true);
    // 말소가 연락을 잠근 채로 커밋 전 — 넣기는 기다린다.
    const insert = db.withShop(shop, (client) => client.query(
      `INSERT INTO crm.appointment (shop_id, start_at, duration_min, created_source, guest_name, naver_booking_key,
         auto_applied_at, auto_applied_contact_id) VALUES ($1, '2027-02-02T03:00:00Z', 60, 'naver', '합성님', $2, now(), $3)`,
      [shop, randomBytes(32), contact.id]));
    const outcome = insert.then(() => 'inserted', (error) => error);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await eraser.query('COMMIT');
    const error = await outcome;
    assert.equal(error.code, '23514');
    assert.equal(error.constraint, 'appointment_auto_applied_contact_live');
  } finally {
    await eraser.end();
  }
});

test('삭제 요청 상태는 앞으로만 — 건너뛰기·되돌리기·끝난 요청 고치기는 거절', async () => {
  const transition = { code: '23514', constraint: 'batch_job_privacy_transition' };
  const created = await request();
  const asSystem = (sql) => asRole('bv_system', shop, (c) => c.query(sql, [created.id]));
  await assert.rejects(asSystem("UPDATE crm.batch_job SET status = 'done', finished_at = now() WHERE id = $1"), transition);
  await assert.rejects(asSystem("UPDATE crm.batch_job SET status = 'rejected', finished_at = now() WHERE id = $1"), transition);
  await asSystem("UPDATE crm.batch_job SET status = 'in_progress' WHERE id = $1");
  await assert.rejects(asSystem("UPDATE crm.batch_job SET status = 'received' WHERE id = $1"), transition);
  await asSystem("UPDATE crm.batch_job SET status = 'rejected', finished_at = now() WHERE id = $1");
  await assert.rejects(asSystem("UPDATE crm.batch_job SET status = 'in_progress', finished_at = NULL WHERE id = $1"), transition);
  await assert.rejects(asSystem(`UPDATE crm.batch_job SET result = '{"erasedContacts": 1}' WHERE id = $1`), transition);
});
