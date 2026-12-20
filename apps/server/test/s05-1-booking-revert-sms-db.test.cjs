// S05-1 24시간 되돌리기 — PATCH 열기와 문자 정리(설계 24 §7 J2·J6, 065) — 실제 PostgreSQL + Nest 앱. 합성 데이터만(절대 규칙 8).
// 수용 기준: M6-R25·M7-R15·H0-18·AC-M6-8. 이 매장은 원장 연락 번호·손님 번호가 없어 D-143 취소 문자 카드를 만들지 못한다 —
// 나간 문자는 경고만(카드가 생기는 경우는 revert-sms-card-db.test.cjs).
// - PATCH { version, status: voided }가 열린다. 안 나간 확정·사전 안내(선점 뒤 대기로 돌아온 것 포함)는 cancelled/appointment_reverted
// - 나갔거나 나가는 중(sent·sending·unknown)인 문자는 그대로 두고 BOOKING_SMS_ALREADY_SENT, 새 문자는 만들지 않는다
// - 되돌린 뒤 대기로 돌아온 확정 문자를 발송 워커가 선점하면 보내지 않고 취소한다
// - 다른 매장 문자는 건드리지 않는다. DB 함수는 다른 매장·voided 아닌 예약을 거부한다
// - 24시간 지난 예약은 PATCH로도 409 UNDO_BLOCKED EXPIRED, 문자도 그대로
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppointmentM1Controller } = require('../dist/appointments-m1/appointment-m1.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'ef'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const service = new AppointmentM1Service();
const [shopA, shopB, userA, customerA, customerB, staffA, staffB] = Array.from({ length: 7 }, () => randomUUID());
const PHONE = '01000007777';
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
let app;
let base;
let day = 0;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic RS-A'), ($2, 'Synthetic RS-B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2)', [shopA, userA]);
  // 번호 없는 손님 — 예약 저장 때 사전 안내가 저절로 생기지 않아 테스트가 넣은 문자만 남는다.
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES
    ($1, $3, '합성 손님A', 'web_manual'), ($2, $4, '합성 손님B', 'web_manual')`, [customerA, customerB, shopA, shopB]);
  await admin.query("INSERT INTO crm.staff (id, shop_id, name) VALUES ($1, $3, 'SA'), ($2, $4, 'SB')", [staffA, staffB, shopA, shopB]);

  class TestModule {}
  Module({ controllers: [AppointmentM1Controller], providers: [DatabaseService, AppointmentM1Service] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  await database.onModuleDestroy();
  try {
    for (const table of ['idempotency_key', 'event_log', 'action_cards', 'sms_messages', 'appointment', 'staff', 'customer', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

const ownerA = 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${userA}:${shopA}`, 600);

async function patchVoided(id, version, key = randomUUID()) {
  const res = await fetch(`${base}/api/appointments/${id}`, {
    method: 'PATCH',
    headers: { Cookie: ownerA, Accept: ENVELOPE, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ version, status: 'voided' }),
  });
  return { status: res.status, replayed: res.headers.get('idempotent-replayed'), body: await res.json() };
}

/** 카드 수락처럼(revertible) 등록한 예약. 날마다 하나라 겹치지 않는다. */
async function book(shop = shopA) {
  day += 1;
  const startAt = new Date(Date.UTC(2027, 1, 1, 2) + day * 86_400_000).toISOString();
  const [customerId, staffId] = shop === shopA ? [customerA, staffA] : [customerB, staffB];
  return database.withShop(shop, (tx) => service.create(tx, shop, { customerId, staffId, startAt, durationMin: 60 }, 'sms', null, { revertible: true }));
}

/** 그 예약에 딸린 합성 문자 한 줄. claimed면 한 번 선점됐던 것(재시도로 대기에 돌아온 것 등). */
async function sms(appointment, { kind = 'booking_confirmed', status = 'scheduled', shop = shopA, claimed = false } = {}) {
  const { rows: [row] } = await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, operation_key, kind,
      status, scheduled_at, appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, claimed_at, quota_reserved_at)
    VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour', $7, $8, '합성 문자', 13, 'SMS', $9, $9) RETURNING id`,
  [shop, shop === shopA ? customerA : customerB, appointment.id, `synthetic-${randomUUID()}`, kind, status, appointment.startAt, PHONE,
    claimed ? new Date() : null]);
  return row.id;
}
/** 발송 워커 역할(bv_system) — 마이그레이션 연결에서 역할만 바꾼다(j2-booking-confirmation-db와 같음). */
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
const smsRow = async (id) => (await admin.query('SELECT status, cancel_reason, version FROM crm.sms_messages WHERE id = $1', [id])).rows[0];
const smsCount = async (appointmentId) => Number((await admin.query(
  'SELECT count(*) FROM crm.sms_messages WHERE appointment_id = $1', [appointmentId])).rows[0].count);

test('PATCH voided: 안 나간 확정(선점 뒤 대기로 돌아온 것)·사전 안내를 취소하고 BOOKING_SMS_CANCELLED, 같은 키는 그대로 재생', async () => {
  const a = await book();
  const confirmation = await sms(a, { claimed: true });
  const preVisit = await sms(a, { kind: 'pre_visit_auto', status: 'blocked_missing_vars' });
  const key = randomUUID();
  const res = await patchVoided(a.id, a.version, key);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.appointment.status, 'voided');
  assert.deepEqual(res.body.data.warnings, [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [confirmation, preVisit] }]);
  for (const id of [confirmation, preVisit]) {
    assert.deepEqual(await smsRow(id).then(({ status, cancel_reason }) => ({ status, cancel_reason })),
      { status: 'cancelled', cancel_reason: 'appointment_reverted' });
  }
  const replay = await patchVoided(a.id, a.version, key);
  assert.equal(replay.replayed, 'true');
  assert.deepEqual(replay.body, res.body);
  assert.equal(await smsCount(a.id), 2, '새 문자(취소 안내 등)를 만들지 않는다');
});

test('이미 나간 확정 문자는 그대로 + BOOKING_SMS_ALREADY_SENT, 안 나간 사전 안내만 취소한다', async () => {
  const a = await book();
  const confirmation = await sms(a, { status: 'sent', claimed: true });
  const preVisit = await sms(a, { kind: 'pre_visit_auto' });
  const before = await smsRow(confirmation);
  const res = await patchVoided(a.id, a.version);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.warnings, [
    { code: 'BOOKING_SMS_CANCELLED', relatedIds: [preVisit] },
    { code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: [confirmation] },
  ]);
  assert.deepEqual(await smsRow(confirmation), before, '나간 문자는 한 칸도 바뀌지 않는다');
  assert.equal(await smsCount(a.id), 2);
});

test('나가는 중(sending)·결과 모름(unknown)도 나간 것으로 보고 건드리지 않는다, 한도에 막힌 확정 문자는 취소', async () => {
  const a = await book();
  const sending = await sms(a, { status: 'sending', claimed: true });
  const unknown = await sms(a, { kind: 'pre_visit_auto', status: 'unknown', claimed: true });
  const res = await patchVoided(a.id, a.version);
  assert.deepEqual(res.body.data.warnings, [{ code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: [sending, unknown] }]);
  assert.equal((await smsRow(sending)).status, 'sending');
  assert.equal((await smsRow(unknown)).status, 'unknown');

  const b = await book();
  const limited = await sms(b, { status: 'blocked_rate_limited', claimed: true });
  const resB = await patchVoided(b.id, b.version);
  assert.deepEqual(resB.body.data.warnings, [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [limited] }]);
  assert.equal((await smsRow(limited)).status, 'cancelled');
});

test('문자가 없으면 경고 없이 되돌린다', async () => {
  const a = await book();
  const res = await patchVoided(a.id, a.version);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.warnings, []);
});

test('발송 워커: 되돌린 뒤 대기로 돌아온 확정 문자(재시도 복귀)는 선점 때 보내지 않고 취소한다', async () => {
  const a = await book();
  const confirmation = await sms(a, { status: 'sending', claimed: true });
  assert.equal((await patchVoided(a.id, a.version)).status, 200);
  // 통신사가 받지 않아(not_accepted) 대기로 돌아오고 차례가 왔다(합성).
  await admin.query("UPDATE crm.sms_messages SET status = 'scheduled', scheduled_at = now() - interval '1 minute' WHERE id = $1", [confirmation]);
  await dispatchSmsForShop(systemDb, shopA, async () => assert.fail('되돌린 예약으로는 보내지 않는다'), { testRecipient: PHONE });
  assert.equal((await smsRow(confirmation)).status, 'cancelled');
});

test('다른 매장 문자는 건드리지 않고, DB 함수는 다른 매장·voided 아닌 예약을 거부한다', async () => {
  const other = await book(shopB);
  const otherSms = await sms(other, { shop: shopB });
  const a = await book();
  await sms(a);
  assert.equal((await patchVoided(a.id, a.version)).status, 200);
  assert.equal((await smsRow(otherSms)).status, 'scheduled');

  await assert.rejects(database.withShop(shopA, (tx) => tx.query('SELECT * FROM crm.settle_booking_sms_on_revert($1, $2)', [shopB, other.id])),
    (error) => error.code === '42501');
  const live = await book();
  const liveSms = await sms(live);
  await assert.rejects(database.withShop(shopA, (tx) => tx.query('SELECT * FROM crm.settle_booking_sms_on_revert($1, $2)', [shopA, live.id])),
    (error) => error.code === '55000');
  assert.equal((await smsRow(liveSms)).status, 'scheduled');
});

test('24시간이 지난 예약은 PATCH로도 409 UNDO_BLOCKED EXPIRED, 예약·문자 그대로', async () => {
  const a = await book();
  const confirmation = await sms(a);
  const { rows: [moved] } = await admin.query(
    "UPDATE crm.appointment SET revertible_until = clock_timestamp() - interval '1 minute' WHERE id = $1 RETURNING version", [a.id]);
  const res = await patchVoided(a.id, moved.version);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'UNDO_BLOCKED');
  assert.equal(res.body.error.details.reason, 'EXPIRED');
  assert.equal((await admin.query('SELECT status FROM crm.appointment WHERE id = $1', [a.id])).rows[0].status, 'scheduled');
  assert.equal((await smsRow(confirmation)).status, 'scheduled');
});
