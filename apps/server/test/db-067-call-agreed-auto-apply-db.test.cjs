require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// v2.6.2(067): 통화로 정한 예약의 수락 없는 등록 자리. 합성 매장·이름·번호만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const customer = randomUUID();
let hour = 0;
const slot = () => { hour += 3; return new Date(Date.UTC(2027, 1, 1, 0) + hour * 3_600_000).toISOString(); };

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'067 call')", [shop]);
  await admin.query("INSERT INTO crm.customer (id,shop_id,name,phone,created_source) VALUES ($1,$2,'합성 손님','01077778888','web_manual')",
    [customer, shop]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

const contact = (channel = 'call') => db.withShop(shop, (client) => client.query(
  `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
   VALUES ($1, $2, $3, now(), '합성 통화 내용') RETURNING id`, [shop, randomUUID(), channel]).then((r) => r.rows[0].id));
const book = (values = {}) => db.withShop(shop, (client) => {
  const row = { customer_id: customer, created_source: 'call', naver_booking_key: null, auto_applied_at: new Date().toISOString(),
    contact: null, revertible: true, ...values };
  return client.query(
    `INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source, naver_booking_key,
       auto_applied_at, auto_applied_contact_id, revertible_until)
     VALUES ($1, $2, $3, 60, $4, $5, $6, $7, CASE WHEN $8 THEN now() + interval '24 hours' END) RETURNING *`,
    [shop, row.customer_id, slot(), row.created_source, row.naver_booking_key, row.auto_applied_at, row.contact, row.revertible])
    .then((r) => r.rows[0]);
});
const rejectsCheck = (promise, constraint = 'appointment_auto_applied_source') =>
  assert.rejects(promise, { code: '23514', constraint });

test('매장 스위치: 기본 꺼짐, 원장(앱 서버)이 자기 매장만 켜고 끈다, 운영 명령도 켠다', async () => {
  const read = () => db.withShop(shop, (client) => client.query('SELECT call_agreed_auto_apply FROM crm.shop WHERE id = $1', [shop]))
    .then((r) => r.rows[0].call_agreed_auto_apply);
  const setFrom = (scope, value) => db.withShop(scope, (client) => client.query(
    'UPDATE crm.shop SET call_agreed_auto_apply = $2 WHERE id = $1', [shop, value])).then((r) => r.rowCount);
  assert.equal(await read(), false);
  assert.equal(await setFrom(shop, true), 1);
  assert.equal(await read(), true);
  assert.equal(await setFrom(randomUUID(), false), 0);
  assert.equal(await read(), true);
  assert.equal(await setFrom(shop, false), 1);
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_provision');
    await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
    assert.equal((await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = true WHERE id = $1', [shop])).rowCount, 1);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
  assert.equal(await read(), true);
});

test('통화 건은 근거 통화·고객·되돌리기 기한이 모두 있을 때만 수락 없이 들어간다', async () => {
  const created = await book({ contact: await contact() });
  assert.equal(created.created_source, 'call');
  assert.ok(created.auto_applied_at && created.revertible_until);
  await rejectsCheck(book({ contact: await contact(), customer_id: null }));
  await rejectsCheck(book({ contact: await contact(), revertible: false }));
  await rejectsCheck(book({ contact: await contact(), naver_booking_key: randomBytes(32) }));
  await rejectsCheck(book({ contact: null }));
});

test('문자·카카오톡 출처는 수락 없이 넣지 못한다', async () => {
  await rejectsCheck(book({ created_source: 'sms', contact: await contact('sms') }));
  await rejectsCheck(book({ created_source: 'kakao', contact: await contact('kakao') }));
});

test('통화 한 건에 자동 등록 하나 — 되돌린 뒤에도 다시 넣지 못한다', async () => {
  const call = await contact();
  const first = await book({ contact: call });
  await assert.rejects(book({ contact: call }), { code: '23505', constraint: 'appointment_one_per_call_contact' });
  await db.withShop(shop, (client) => client.query("UPDATE crm.appointment SET status = 'voided' WHERE id = $1", [first.id]));
  await assert.rejects(book({ contact: call }), { code: '23505', constraint: 'appointment_one_per_call_contact' });
});

test('근거 연락의 채널은 출처와 같아야 한다 — 문자·카톡 연락을 통화 건으로, 통화를 네이버 건으로 넣지 못한다 (#303)', async () => {
  const channel = { code: '23514', constraint: 'appointment_auto_applied_channel' };
  await assert.rejects(book({ contact: await contact('sms') }), channel);
  await assert.rejects(book({ contact: await contact('kakao') }), channel);
  await assert.rejects(book({ created_source: 'naver', naver_booking_key: randomBytes(32), contact: await contact('call') }), channel);
});
