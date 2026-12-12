require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// v2.6.2 A0-4(059): 네이버 확정 예약의 수락 없는 등록 자리. 합성 매장·이름만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const customer = randomUUID();
let hour = 0;
const slot = () => { hour += 3; return new Date(Date.UTC(2027, 0, 4, 0) + hour * 3_600_000).toISOString(); };

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'A0 naver'),($2,'A0 naver other')", shops);
  await admin.query("INSERT INTO crm.customer (id,shop_id,name,phone,created_source) VALUES ($1,$2,'합성 손님','01055556666','web_manual')",
    [customer, shop]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const naverContact = (shopId = shop) => db.withShop(shopId, (client) => client.query(
  `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
   VALUES ($1, $2, 'naver', now(), '합성님, 합성 시술, 새로운 예약이 확정되었습니다.') RETURNING id`, [shopId, randomUUID()])
  .then((r) => r.rows[0].id));
const book = (values = {}, shopId = shop) => db.withShop(shopId, (client) => {
  const row = { customer_id: null, created_source: 'naver', guest_name: '합성님', naver_booking_key: randomBytes(32),
    auto_applied_at: new Date().toISOString(), contact: null, start_at: slot(), ...values };
  return client.query(
    `INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source, guest_name, naver_booking_key,
       auto_applied_at, auto_applied_contact_id, revertible_until)
     VALUES ($1, $2, $3, 60, $4, $5, $6, $7, $8, now() + interval '24 hours') RETURNING *`,
    [shopId, row.customer_id, row.start_at, row.created_source, row.guest_name, row.naver_booking_key, row.auto_applied_at, row.contact])
    .then((r) => r.rows[0]);
});

test('네이버 확정 예약은 고객 없이 알림 속 이름만 갖고 들어간다', async () => {
  const created = await book({ contact: await naverContact() });
  assert.equal(created.customer_id, null);
  assert.equal(created.guest_name, '합성님');
  assert.equal(created.status, 'scheduled');
});

test('고객 없는 예약은 네이버 자동 등록에만 — 손 입력·이름 없음·근거 알림 없음은 거절', async () => {
  const contact = await naverContact();
  await assert.rejects(book({ created_source: 'web_manual', auto_applied_at: null, naver_booking_key: null, contact: null }),
    { code: '23514', constraint: 'appointment_customer_or_naver_guest' });
  await assert.rejects(book({ guest_name: null, contact }), { code: '23514', constraint: 'appointment_customer_or_naver_guest' });
  await assert.rejects(book({ contact: null }), { code: '23514', constraint: 'appointment_auto_applied_is_naver' });
  await assert.rejects(book({ customer_id: customer, contact }), { code: '23514', constraint: 'appointment_guest_only_without_customer' });
});

test('살아 있는 네이버 예약 하나에 캘린더 예약 하나 — 되돌린 뒤에는 다시 들어온다', async () => {
  const key = randomBytes(32);
  const first = await book({ naver_booking_key: key, contact: await naverContact() });
  await assert.rejects(book({ naver_booking_key: key, contact: await naverContact() }),
    { code: '23505', constraint: 'appointment_one_per_naver_booking' });
  await db.withShop(shop, (client) => client.query("UPDATE crm.appointment SET status = 'voided' WHERE id = $1", [first.id]));
  await book({ naver_booking_key: key, contact: await naverContact() });
});

test('손님 묻기 카드에서 고객을 정하면 고객을 채우고 알림 속 이름을 비운다', async () => {
  const created = await book({ contact: await naverContact() });
  const { rows: [linked] } = await db.withShop(shop, (client) => client.query(
    'UPDATE crm.appointment SET customer_id = $2 WHERE id = $1 RETURNING customer_id, guest_name, version',
    [created.id, customer]));
  assert.deepEqual(linked, { customer_id: customer, guest_name: null, version: 2 });
  await assert.rejects(db.withShop(shop, (client) => client.query(
    'UPDATE crm.appointment SET customer_id = NULL WHERE id = $1', [created.id])), { code: '23514' });
  // 앱 서버는 이름을 고칠 권한이 없어서, 고객을 비우며 이름을 다시 넣는 한 문장도 막힌다.
  await assert.rejects(db.withShop(shop, (client) => client.query(
    "UPDATE crm.appointment SET customer_id = NULL, guest_name = '합성 손님' WHERE id = $1", [created.id])), { code: '42501' });
  // 운영 역할로 보내도 트리거가 막는다.
  await assert.rejects(admin.query(
    "UPDATE crm.appointment SET customer_id = NULL, guest_name = '합성 손님' WHERE id = $1", [created.id]),
  { code: '23514', constraint: 'appointment_customer_stays_linked' });
});

test('예약 이력(영구 기록)에는 알림 속 손님 이름이 남지 않는다', async () => {
  const created = await book({ contact: await naverContact() });
  await db.withShop(shop, (client) => client.query('UPDATE crm.appointment SET customer_id = $2 WHERE id = $1', [created.id, customer]));
  const { rows } = await admin.query(
    "SELECT detail FROM crm.event_log WHERE shop_id = $1 AND target_id = $2 AND event_type = 'appointment_history'", [shop, created.id]);
  assert.ok(rows.length >= 2);
  for (const { detail } of rows) {
    assert.equal('guest_name' in (detail.after ?? {}), false);
    assert.equal('guest_name' in (detail.before ?? {}), false);
  }
});

test('근거 알림은 같은 매장 연락만', async () => {
  await assert.rejects(book({ contact: await naverContact(otherShop) }), { code: '23503' });
});

test('매장 스위치: 기본 켜짐, 원장 세션은 못 바꾸고 운영 명령만 끈다', async () => {
  const { rows: [row] } = await db.withShop(shop, (client) => client.query('SELECT naver_confirmed_auto_apply FROM crm.shop WHERE id = $1', [shop]));
  assert.equal(row.naver_confirmed_auto_apply, true);
  await assert.rejects(db.withShop(shop, (client) => client.query(
    'UPDATE crm.shop SET naver_confirmed_auto_apply = false WHERE id = $1', [shop])), { code: '42501' });
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_provision');
    await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
    const result = await admin.query('UPDATE crm.shop SET naver_confirmed_auto_apply = false WHERE id = $1', [shop]);
    assert.equal(result.rowCount, 1);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
});
