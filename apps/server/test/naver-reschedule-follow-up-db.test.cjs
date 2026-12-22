require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { createHomeCard, listHomeCards } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { dismiss, finalizeExpiredDismissals } = require('../dist/actions/completion-dismiss.service.js');

// D-186: 네이버 요청 시각을 고쳐 수락 → CRM은 고친 시각, 확정 문자 보류 + "네이버에서 시각을 맞춰 주세요" 후속 조치 카드.
// [네이버에서 확정했어요] → 다시 판정해 한 통, [치우기] → 보류 문자 버림. 합성 매장·손님·번호만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const on = randomUUID();
const other = randomUUID();
const shops = [on, other];
let day = 3;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) SELECT id, '합성 시각 매장', '01000000000' FROM unnest($1::uuid[]) id", [shops]);
  await admin.query(`INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at)
    VALUES ($1, 'connected', 'test_account', $2, now(), 'fake-admin', now(), now())`, [on, 'c'.repeat(64)]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'naver_job', 'naver_connection', 'action_cards', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${t} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

/** 네이버 예약 요청 알림(오후 3시)에서 온 등록 카드. */
async function card() {
  day += 1;
  const at = new Date(Date.now() + day * 86_400_000 + 9 * 3_600_000);
  const [y, m, d] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()];
  const startAt = new Date(Date.UTC(y, m - 1, d, 6, 0)).toISOString();
  const { rows: [contact] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label)
    VALUES ($1, $2, 'naver', now(), $3, '네이버 예약') RETURNING id`,
  [on, randomUUID(), `합성요청님, 커트, ${y}.${m}.${d}. 오후 3:00, 새로운 예약이 접수되었습니다. 예약번호 SYN-2001`]);
  const { rows: [customer] } = await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성요청', $2, 'web_manual') RETURNING id",
    [on, `0100000${String(5000 + day)}`]);
  const { id } = await db.withShop(on, (tx) => createHomeCard(tx, on, { contactId: contact.id, payload: {
    kind: 'booking_registration', summary: '네이버 예약', receivedAt: new Date().toISOString(), customerName: '합성요청', customerPhone: null,
    startAt, durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null } }));
  return { id, startAt, customerId: customer.id };
}
const response = () => ({ headers: {}, status(code) { this.statusCode = code; }, setHeader(k, v) { this.headers[k] = v; } });
const post = (cardId, action, body, key = randomUUID(), shop = on) => ({ method: 'POST', url: `/api/actions/${cardId}/${action}`, headers: { 'idempotency-key': key }, body, ownerSurface: 'web', shop });
/** 원장이 두 시간 뒤(오후 5시)로 고쳐 수락한다. */
function acceptMoved(c, changes = {}) {
  const startAt = new Date(Date.parse(c.startAt) + 2 * 3_600_000).toISOString();
  return service.accept(db, on, c.id, post(c.id, 'accept', { cardVersion: 1, changes: { customerId: c.customerId, startAt, ...changes }, clearedBlanks: ['menu'], acceptSurface: 'web' }), response());
}
const confirm = (followUp, { key, shop = on, surface = 'web' } = {}) =>
  service.accept(db, shop, followUp.id, post(followUp.id, 'accept', { cardVersion: followUp.cardVersion, changes: {}, acceptSurface: surface }, key), response());
const sms = async (appointmentId) => (await admin.query("SELECT status FROM crm.sms_messages WHERE appointment_id = $1 AND kind = 'booking_confirmed'", [appointmentId])).rows;
const followUps = async () => (await db.withShop(on, (tx) => listHomeCards(tx, on, null, 100))).filter((c) => c.kind === 'follow_up');
const followUpOf = async (appointmentId) => (await followUps()).find((c) => c.appointment.id === appointmentId);

test('시각을 고쳐 수락: 예약은 고친 시각, 네이버 작업·확정 문자 없음, 후속 조치 카드 한 장', async () => {
  const c = await card();
  const result = await acceptMoved(c);
  assert.equal(result.startAt, new Date(Date.parse(c.startAt) + 2 * 3_600_000).toISOString());
  assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'naver_time_mismatch', scheduledAt: null });
  assert.deepEqual((await admin.query('SELECT id FROM crm.naver_job WHERE target_id = $1', [result.appointmentId])).rows, []);
  assert.deepEqual(await sms(result.appointmentId), [], '확정 문자는 보류');
  const cards = (await followUps()).filter((f) => f.appointment.id === result.appointmentId);
  assert.equal(cards.length, 1);
  const [f] = cards;
  assert.deepEqual([f.reason, f.summary, f.requestedStartAt, f.appointment.startAt, f.customer.name, f.smsHeld],
    ['naver_time_mismatch', '네이버에서 시각을 맞춰 주세요', c.startAt, result.startAt, '합성요청', true]);
});

test('[네이버에서 확정했어요]: 확정 문자 한 통 — 같은 키 재전송·다른 키로 또 눌러도 한 통', async () => {
  const { appointmentId } = await acceptMoved(await card());
  const f = await followUpOf(appointmentId);
  const key = randomUUID();
  const first = await confirm(f, { key });
  assert.deepEqual([first.kind, first.outcome, first.confirmationSms.willSend], ['follow_up', 'accepted', true]);
  assert.deepEqual(await confirm(f, { key }), first, '같은 키는 같은 응답');
  await assert.rejects(confirm(f), { code: 'INVALID_TRANSITION' }, '이미 처리한 카드');
  assert.equal((await sms(appointmentId)).length, 1);
  assert.equal(await followUpOf(appointmentId), undefined, '목록에서 빠진다');
});

test('[치우기]: 보류 문자는 버려진다(3초 뒤 치우기가 확정돼도 문자 없음)', async () => {
  const { appointmentId } = await acceptMoved(await card());
  const f = await followUpOf(appointmentId);
  const started = await dismiss(db, on, f.id, post(f.id, 'dismiss', { mode: 'soft', cardVersion: f.cardVersion }), response());
  assert.equal(started.status, 'dismissing');
  assert.equal(await followUpOf(appointmentId), undefined);
  // 3초를 기다리지 않게 기한만 과거로 옮기고(s10 테스트와 같음) 1분 틱처럼 bv_system으로 확정한다.
  await admin.query('BEGIN');
  await admin.query("SET LOCAL session_replication_role = 'replica'");
  await admin.query("UPDATE crm.action_cards SET undo_until = now() - interval '1 second' WHERE id = $1", [f.id]);
  await admin.query('COMMIT');
  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE bv_system');
  await admin.query("SELECT set_config('app.shop_id', $1, true)", [on]);
  assert.equal(await finalizeExpiredDismissals(admin, on), 1);
  await admin.query('COMMIT');
  assert.deepEqual(await sms(appointmentId), []);
});

test('두 요청을 고쳐 수락하면 카드도 두 장(작업이 없어도 요청 카드마다)', async () => {
  const a = await acceptMoved(await card());
  const b = await acceptMoved(await card());
  assert.ok(await followUpOf(a.appointmentId));
  assert.ok(await followUpOf(b.appointmentId));
});

test('확정 문자를 끄고 고쳐 수락: 카드는 뜨고 [확정했어요]에도 보내지 않는다', async () => {
  const { appointmentId } = await acceptMoved(await card(), { sendConfirmation: false });
  const f = await followUpOf(appointmentId);
  assert.equal(f.smsHeld, false);
  const result = await confirm(f);
  assert.deepEqual([result.confirmationSms.willSend, result.confirmationSms.reason], [false, 'turned_off']);
  assert.deepEqual(await sms(appointmentId), []);
});

test('그 사이 손님이 수신 거부했으면 누를 때 다시 판정해 보내지 않는다', async () => {
  const c = await card();
  const { appointmentId } = await acceptMoved(c);
  await admin.query('UPDATE crm.customer SET sms_opt_out = true WHERE id = $1', [c.customerId]);
  const result = await confirm(await followUpOf(appointmentId));
  assert.deepEqual([result.confirmationSms.willSend, result.confirmationSms.reason], [false, 'opted_out']);
  assert.deepEqual(await sms(appointmentId), []);
});

test('예약이 취소됐으면 409이고 카드는 남는다(치우기만)', async () => {
  const { appointmentId } = await acceptMoved(await card());
  await admin.query("UPDATE crm.appointment SET status = 'cancelled' WHERE id = $1", [appointmentId]);
  const f = await followUpOf(appointmentId);
  await assert.rejects(confirm(f), (e) => e.code === 'INVALID_TRANSITION' && e.details.reason === 'APPOINTMENT_NOT_SCHEDULED');
  assert.deepEqual(await sms(appointmentId), []);
  assert.ok(await followUpOf(appointmentId));
});

test('폰 알림 바로 수락은 받지 않고, 다른 매장은 카드를 찾지 못한다', async () => {
  const { appointmentId } = await acceptMoved(await card());
  const f = await followUpOf(appointmentId);
  await assert.rejects(confirm(f, { surface: 'notification' }), { code: 'CARD_NOT_CLEAN' });
  await assert.rejects(confirm(f, { shop: other }), { status: 404 });
  assert.deepEqual(await sms(appointmentId), []);
});

test('시각 그대로 수락은 지금처럼 확정 작업이고 후속 조치 카드는 없다', async () => {
  const c = await card();
  const result = await service.accept(db, on, c.id, post(c.id, 'accept', { cardVersion: 1, changes: { customerId: c.customerId }, clearedBlanks: ['menu'], acceptSurface: 'web' }), response());
  assert.equal((await admin.query('SELECT id FROM crm.naver_job WHERE target_id = $1', [result.appointmentId])).rows.length, 1);
  assert.equal(await followUpOf(result.appointmentId), undefined);
});
