// 되돌리기 취소 문자 카드(D-143·D-144, M7-R15·ST-M7-37·AC-M7-14, 073) — 실제 PostgreSQL. 합성 매장·손님·번호만(절대 규칙 8).
// - 확정·사전 안내 문자가 한 통이라도 나간 예약을 되돌리면 카드 한 장(CANCEL_SMS_CARD_CREATED), 문구는 부록 91.1 확정(취소) + 꼬리말
// - 안 나갔거나, 손님 번호가 없거나, 원장 연락 번호가 없으면 카드 없이 지금처럼(BOOKING_SMS_ALREADY_SENT)
// - 수락하면 취소 문자 한 통(Tier 3). 같은 키 재전송은 재생, 다른 키 두 번째 수락은 409 — 문자는 늘 한 통
// - 다른 매장 카드는 404, 만료(원래 예약 시각)는 409·만료 작업이 닫음, 알림 수락·다른 칸은 막음
// - 원래 문자가 모두 실패로 끝났으면 보내지 않음(original_not_sent), 밤이면 08:00, 그때 예약이 시작하면 보내지 않음
// - 발송 워커는 되돌린 예약의 취소 문자를 보낸다
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');
const { expireCards } = require('../dist/agent/card-expirer.js');
const { settleBookingSmsOnRevert } = require('../dist/sms/booking-revert-sms.js');
const { queueRevertCancelSms } = require('../dist/sms/booking-revert-sms-card.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const appointments = new AppointmentM1Service();
const service = new HomeCardAcceptService(appointments, new CustomerService(new CustomerSmsSync()));
const shops = [randomUUID(), randomUUID(), randomUUID()];
const [shop, otherShop, noOwnerShop] = shops;
const [withPhone, noPhone, otherCustomer, noOwnerCustomer] = Array.from({ length: 4 }, () => randomUUID());
const PHONE = '01000008811';
let day = 0;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query(`INSERT INTO crm.shop (id, name, owner_contact_phone) VALUES
    ($1, '합성 취소문자', '01000000000'), ($2, '합성 다른매장', '01000000000'), ($3, '합성 원장번호없음', NULL)`, shops);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES
    ($1, $5, '합성 손님', $8, 'web_manual'), ($2, $5, '합성 번호없음', NULL, 'web_manual'),
    ($3, $6, '합성 다른손님', '01000008812', 'web_manual'), ($4, $7, '합성 원장없음손님', '01000008813', 'web_manual')`,
  [withPhone, noPhone, otherCustomer, noOwnerCustomer, shop, otherShop, noOwnerShop, PHONE]);
});

after(async () => {
  await db.onModuleDestroy();
  try {
    for (const table of ['idempotency_key', 'event_log', 'sms_messages', 'action_cards', 'appointment', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

/** 카드 수락처럼(revertible) 등록한 예약. 날마다 하나(한국 시각 낮 12시)라 겹치지 않는다. */
async function book({ shopId = shop, customerId = withPhone, startAt } = {}) {
  day += 1;
  const start = startAt ?? new Date(Date.UTC(2027, 2, 1, 3) + day * 86_400_000).toISOString();
  return db.withShop(shopId, (tx) => appointments.create(tx, shopId, { customerId, staffId: null, startAt: start, durationMin: 60 }, 'sms', null, { revertible: true }));
}

/** 그 예약에 딸린 합성 문자 한 줄(이미 나간 확정 문자 등). */
async function sms(appointment, { shopId = shop, customerId = withPhone, kind = 'booking_confirmed', status = 'sent' } = {}) {
  const { rows: [row] } = await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, operation_key, kind,
      status, scheduled_at, appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, claimed_at, quota_reserved_at)
    VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, '합성 문자', 13, 'SMS', now(), now()) RETURNING id`,
  [shopId, customerId, appointment.id, `synthetic-${randomUUID()}`, kind, status, appointment.startAt, PHONE]);
  return row.id;
}

const revert = (appointment, shopId = shop) => db.withShop(shopId, (tx) => appointments.setStatus(tx, shopId, appointment.id,
  { version: appointment.version, status: 'voided' }, { revert: { settleSms: settleBookingSmsOnRevert } }));

function accept(cardId, values = {}, { key = randomUUID(), shopId = shop } = {}) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { cardVersion: 1, changes: {}, acceptSurface: 'web', ...values };
  const request = { method: 'POST', url: `/api/actions/${cardId}/accept`, headers: { 'idempotency-key': key }, body };
  return service.accept(db, shopId, cardId, request, response).then((result) => ({ result, response }));
}

async function rejects(promise, status, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status, error.message);
    assert.equal(error.code, code);
    return true;
  });
}

/** 나간 확정 문자가 있는 예약을 되돌려 카드를 만든다. */
async function cardFor(options = {}) {
  const appointment = await book(options);
  const sent = await sms(appointment);
  const saved = await revert(appointment);
  const created = saved.warnings.find((w) => w.code === 'CANCEL_SMS_CARD_CREATED');
  assert.ok(created, JSON.stringify(saved.warnings));
  return { appointment, sent, cardId: created.relatedIds[0], warnings: saved.warnings };
}

const cancelSms = async (appointmentId) => (await admin.query(
  "SELECT status, rendered_body, recipient_phone, scheduled_at FROM crm.sms_messages WHERE appointment_id = $1 AND kind = 'booking_cancelled'",
  [appointmentId])).rows;
const cardRow = async (id) => (await admin.query('SELECT status, dismiss_reason, version FROM crm.action_cards WHERE id = $1', [id])).rows[0];

test('나간 확정 문자가 있으면 되돌릴 때 카드 한 장, 홈 목록에 부록 91.1 취소 문구·만료 = 원래 예약 시각', async () => {
  const { appointment, cardId, warnings } = await cardFor();
  assert.equal(warnings.at(-1).code, 'CANCEL_SMS_CARD_CREATED');
  assert.ok(!warnings.some((w) => w.code === 'BOOKING_SMS_ALREADY_SENT'), '카드를 만들면 ALREADY_SENT는 내지 않는다');
  const listed = (await db.withShop(shop, (tx) => listHomeCards(tx, shop, null, 50))).find((c) => c.id === cardId);
  assert.equal(listed.kind, 'booking_revert_sms');
  assert.deepEqual(listed.customer, { name: '합성 손님' });
  assert.equal(listed.appointment.id, appointment.id);
  assert.equal(Date.parse(listed.appointment.startAt), Date.parse(appointment.startAt));
  assert.equal(Date.parse(listed.expiresAt), Date.parse(appointment.startAt), 'D-144');
  assert.match(listed.smsText, /^\[합성 취소문자\] 합성 손님님, .+ 예약이 취소되었습니다\.\n문의 010-0000-0000$/u);
  assert.deepEqual(await cancelSms(appointment.id), [], '수락 전에는 취소 문자가 없다(Tier 3)');
});

test('카드를 만들 수 없으면 지금처럼 BOOKING_SMS_ALREADY_SENT만: 안 나감·손님 번호 없음·원장 연락 번호 없음', async () => {
  const unsent = await book();
  await sms(unsent, { status: 'scheduled' });
  assert.deepEqual((await revert(unsent)).warnings.map((w) => w.code), ['BOOKING_SMS_CANCELLED']);

  const missing = await book({ customerId: noPhone });
  const sentId = await sms(missing, { customerId: noPhone });
  const alreadySent = (warnings) => {
    assert.ok(!warnings.some((w) => w.code === 'CANCEL_SMS_CARD_CREATED'), JSON.stringify(warnings));
    return warnings.find((w) => w.code === 'BOOKING_SMS_ALREADY_SENT');
  };
  assert.deepEqual(alreadySent((await revert(missing)).warnings), { code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: [sentId] });

  const noOwner = await book({ shopId: noOwnerShop, customerId: noOwnerCustomer });
  const noOwnerSent = await sms(noOwner, { shopId: noOwnerShop, customerId: noOwnerCustomer });
  assert.deepEqual(alreadySent((await revert(noOwner, noOwnerShop)).warnings), { code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: [noOwnerSent] });
  const { rows: [{ n }] } = await admin.query("SELECT count(*)::int AS n FROM crm.action_cards WHERE kind = 'booking_revert_sms' AND appointment_id = ANY($1)",
    [[unsent.id, missing.id, noOwner.id]]);
  assert.equal(n, 0);
});

test('수락하면 카드 문구 그대로 취소 문자 한 통, 같은 키는 재생, 다른 키 두 번째 수락은 409 — 문자는 늘 한 통', async () => {
  const { appointment, cardId } = await cardFor();
  const key = randomUUID();
  const { result, response } = await accept(cardId, {}, { key });
  assert.equal(response.statusCode, 200);
  assert.equal(result.kind, 'booking_revert_sms');
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.confirmationSms.willSend, true);
  assert.equal(result.confirmationSms.reason, null);
  const [queued] = await cancelSms(appointment.id);
  assert.equal(queued.status, 'scheduled');
  assert.equal(queued.recipient_phone, PHONE);
  const listedText = (await admin.query('SELECT payload->>\'smsText\' AS t FROM crm.action_cards WHERE id = $1', [cardId])).rows[0].t;
  assert.equal(queued.rendered_body, listedText, '원장이 본 글 그대로 나간다');
  assert.equal((await cardRow(cardId)).status, 'resolved');
  const { rows: [outcome] } = await admin.query('SELECT outcome, card_kind FROM crm.card_outcomes WHERE card_id = $1', [cardId]);
  assert.deepEqual(outcome, { outcome: 'accepted_as_is', card_kind: 'booking_revert_sms' });

  const replay = await accept(cardId, {}, { key });
  assert.equal(replay.response.headers['Idempotent-Replayed'] ?? replay.response.headers['idempotent-replayed'], 'true');
  assert.deepEqual(replay.result, result);
  await rejects(accept(cardId), 409, 'INVALID_TRANSITION');
  assert.equal((await cancelSms(appointment.id)).length, 1);
});

test('다른 매장 카드는 404, 버전이 다르면 409, 알림 수락·다른 칸은 막고 카드는 그대로', async () => {
  const { appointment, cardId } = await cardFor();
  await rejects(accept(cardId, {}, { shopId: otherShop }), 404, 'NOT_FOUND');
  await rejects(accept(cardId, { cardVersion: 2 }), 409, 'VERSION_CONFLICT');
  await rejects(accept(cardId, { acceptSurface: 'notification' }), 409, 'CARD_NOT_CLEAN');
  await rejects(accept(cardId, { changes: { sendConfirmation: false } }), 422, 'VALIDATION_FAILED');
  await rejects(accept(cardId, { clearedBlanks: ['menu'] }), 422, 'VALIDATION_FAILED');
  assert.equal((await cardRow(cardId)).status, 'pending');
  assert.deepEqual(await cancelSms(appointment.id), []);
});

test('원래 예약 시각이 지나면 수락은 409 CARD_EXPIRED, 만료 작업이 알림 없이 닫는다(D-144)', async () => {
  const { appointment, cardId } = await cardFor();
  await admin.query("UPDATE crm.action_cards SET expires_at = now() - interval '1 minute' WHERE id = $1", [cardId]);
  // 위 UPDATE도 카드 version을 올린다 — 버전 충돌이 아니라 만료로 막히는지 보려고 지금 버전으로 수락한다.
  await rejects(accept(cardId, { cardVersion: (await cardRow(cardId)).version }), 409, 'CARD_EXPIRED');
  await expireCards(db, shop);
  assert.deepEqual(await cardRow(cardId).then(({ status, dismiss_reason }) => ({ status, dismiss_reason })), { status: 'dismissed', dismiss_reason: 'expired' });
  const { rows: [outcome] } = await admin.query('SELECT outcome FROM crm.card_outcomes WHERE card_id = $1', [cardId]);
  assert.equal(outcome.outcome, 'expired');
  assert.deepEqual(await cancelSms(appointment.id), []);
});

test('나간 줄 알았던 원래 문자가 모두 실패로 끝났으면 보내지 않고 카드를 닫는다(original_not_sent)', async () => {
  const { appointment, sent, cardId } = await cardFor();
  await admin.query("UPDATE crm.sms_messages SET status = 'failed' WHERE id = $1", [sent]);
  const { result } = await accept(cardId);
  assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'original_not_sent', scheduledAt: null });
  assert.equal((await cardRow(cardId)).status, 'resolved');
  assert.deepEqual(await cancelSms(appointment.id), []);
});

test('수락 때 손님이 수신 거부면 보내지 않는다(opted_out)', async () => {
  const optOut = randomUUID();
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 거부손님', '01000008814', 'web_manual')", [optOut, shop]);
  const appointment = await book({ customerId: optOut });
  await sms(appointment, { customerId: optOut });
  const cardId = (await revert(appointment)).warnings.find((w) => w.code === 'CANCEL_SMS_CARD_CREATED').relatedIds[0];
  await admin.query('UPDATE crm.customer SET sms_opt_out = true WHERE id = $1', [optOut]);
  const { result } = await accept(cardId);
  assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'opted_out', scheduledAt: null });
  assert.deepEqual(await cancelSms(appointment.id), []);
});

test('밤(21:00~08:00) 수락은 다음 08:00, 그때 예약이 시작했으면 보내지 않는다(D-160, starts_before_send)', async () => {
  // 한국 시각 2027-05-10 12:00 예약, 전날 23:00에 수락 → 05-10 08:00(KST) = 2027-05-09T23:00Z.
  const noon = await cardFor({ startAt: '2027-05-10T03:00:00.000Z' });
  const payload = (await admin.query('SELECT payload FROM crm.action_cards WHERE id = $1', [noon.cardId])).rows[0].payload;
  const night = new Date('2027-05-09T14:00:00.000Z');
  const plan = await db.withShop(shop, (tx) => queueRevertCancelSms(tx, shop, noon.appointment.id, payload, night));
  assert.deepEqual(plan, { willSend: true, reason: null, scheduledAt: '2027-05-09T23:00:00.000Z' });

  // 한국 시각 07:30 예약이면 08:00에는 이미 시작했다.
  const early = await cardFor({ startAt: '2027-05-11T22:30:00.000Z' });
  const earlyPayload = (await admin.query('SELECT payload FROM crm.action_cards WHERE id = $1', [early.cardId])).rows[0].payload;
  const skipped = await db.withShop(shop, (tx) => queueRevertCancelSms(tx, shop, early.appointment.id, earlyPayload, new Date('2027-05-11T14:00:00.000Z')));
  assert.deepEqual(skipped, { willSend: false, reason: 'starts_before_send', scheduledAt: null });
  assert.deepEqual(await cancelSms(early.appointment.id), []);
});

test('발송 워커: 되돌린 예약의 취소 문자를 카드 문구 그대로 한 번 보낸다', async () => {
  const { appointment, cardId } = await cardFor({ startAt: '2027-06-10T03:00:00.000Z' });
  const payload = (await admin.query('SELECT payload FROM crm.action_cards WHERE id = $1', [cardId])).rows[0].payload;
  const morning = new Date('2027-06-09T01:00:00.000Z'); // 한국 시각 10:00
  await db.withShop(shop, (tx) => queueRevertCancelSms(tx, shop, appointment.id, payload, morning));
  // 앞 테스트가 넣은 다른 예약의 취소 문자는 이 시계로도 차례가 되므로 비켜 둔다(이 예약 한 통만 본다).
  await admin.query("UPDATE crm.sms_messages SET status = 'cancelled' WHERE shop_id = $1 AND appointment_id <> $2 AND status = 'scheduled'",
    [shop, appointment.id]);
  const systemDb = {
    async withSystem(run) {
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE bv_system');
        const result = await run(admin);
        await admin.query('COMMIT');
        return result;
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    },
  };
  const delivered = [];
  await dispatchSmsForShop(systemDb, shop, async (message) => {
    delivered.push(message);
    return { status: 'sent', providerId: `synthetic-${delivered.length}` };
  }, { clock: () => morning, testRecipient: PHONE });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].body, payload.smsText);
  assert.equal((await cancelSms(appointment.id))[0].status, 'sent');
});
