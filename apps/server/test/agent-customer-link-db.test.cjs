require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { NaverWorker } = require('../dist/agent/naver-worker.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');
const { linkCustomer } = require('../dist/actions/customer-link.js');

// #297 나5 손님 묻기 카드 — 대기 목록에 뜨고, 기존 고객·새 고객·나중에로 답한다(A8 N-R6, AC-NAV-6·11). 합성 매장·이름·번호만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const worker = new NaverWorker(db, Buffer.alloc(32, 9));
const services = { appointments: new AppointmentM1Service(), customers: new CustomerService() };
let known;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 손님 묻기 매장')", [shop]);
  known = (await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성하늘', '01055501234', 'web_manual') RETURNING id", [shop])).rows[0].id;
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

async function confirmed(days, name) {
  const d = new Date(Date.now() + days * 86_400_000);
  const k = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0) + 9 * 3_600_000);
  await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label, status)
    VALUES ($1, $2, 'naver', now(), $3, '네이버 예약', 'received')`,
  [shop, randomUUID(), `${name}님, 커트, ${k.getUTCFullYear()}.${k.getUTCMonth() + 1}.${k.getUTCDate()}. 오후 3:00, 새로운 예약이 확정되었습니다.`]);
  await worker.runShop(shop);
  return (await list()).find((c) => c.kind === 'customer_link' && c.guestName === name);
}
const list = () => db.withShop(shop, (client) => listHomeCards(client, shop, null, 20));
function link(cardId, body) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/actions/${cardId}/link-customer`, headers: { 'idempotency-key': randomUUID() }, body, ownerSurface: 'app' };
  return linkCustomer(db, services, shop, cardId, request, response);
}
const appt = (id) => admin.query('SELECT customer_id, guest_name, version FROM crm.appointment WHERE id = $1', [id]).then((r) => r.rows[0]);

describe('손님 묻기 카드', () => {
  it('같은 이름 고객이 후보로 붙은 카드가 대기 목록에 뜨고, 기존 고객을 고르면 예약에 이어지고 카드는 빠진다', async () => {
    const card = await confirmed(3, '합성하늘');
    assert.deepEqual(card.candidates, [{ id: known, name: '합성하늘', phoneTail: '1234' }]);
    assert.equal(card.status, 'pending');
    await assert.rejects(link(card.id, { cardVersion: card.cardVersion + 1, choice: { kind: 'later' } }), (e) => e.status === 409 && e.code === 'VERSION_CONFLICT');
    const result = await link(card.id, { cardVersion: card.cardVersion, choice: { kind: 'existing', customerId: known } });
    assert.equal(result.outcome, 'linked');
    const a = await appt(card.appointmentId);
    assert.deepEqual([a.customer_id, a.guest_name, a.version], [known, null, result.appointmentVersion]);
    assert.equal((await list()).some((c) => c.id === card.id), false);
    const { rows: confirmations } = await admin.query("SELECT 1 FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_confirmed'", [shop, card.appointmentId]);
    assert.equal(confirmations.length, 0);
    await assert.rejects(link(card.id, { cardVersion: card.cardVersion + 1, choice: { kind: 'later' } }), (e) => e.status === 409);
  });

  it('새 고객으로 등록하면 고객이 생기고 예약에 이어진다', async () => {
    const card = await confirmed(4, '합성바다');
    assert.deepEqual(card.candidates, []);
    const result = await link(card.id, { cardVersion: card.cardVersion, choice: { kind: 'create', name: '합성바다', phone: '01055509876' } });
    const { rows: [c] } = await admin.query('SELECT name, phone FROM crm.customer WHERE id = $1', [result.customerId]);
    assert.deepEqual(c, { name: '합성바다', phone: '01055509876' });
    assert.equal((await appt(card.appointmentId)).customer_id, result.customerId);
  });

  it('나중에: 예약과 카드가 그대로 남고, 같은 카드로 이어서 고객을 연결한다. 모르는 선택은 422', async () => {
    const card = await confirmed(5, '합성구름');
    await assert.rejects(link(card.id, { cardVersion: card.cardVersion, choice: { kind: 'maybe' } }), (e) => e.status === 422);
    const result = await link(card.id, { cardVersion: card.cardVersion, choice: { kind: 'later' } });
    assert.deepEqual([result.outcome, result.customerId], ['later', null]);
    assert.deepEqual(await appt(card.appointmentId), { customer_id: null, guest_name: '합성구름', version: result.appointmentVersion });
    assert.deepEqual((await list()).find((c) => c.id === card.id), card);
    const linked = await link(card.id, { cardVersion: card.cardVersion, choice: { kind: 'existing', customerId: known } });
    assert.equal(linked.outcome, 'linked');
    assert.equal((await appt(card.appointmentId)).customer_id, known);
    assert.equal((await list()).some((c) => c.id === card.id), false);
  });
});
