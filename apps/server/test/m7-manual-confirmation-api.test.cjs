// 손 입력 확정 문자 스위치(M7-F2, D-34·D-114): 웹 예약 등록(POST /api/appointments)이 같은 트랜잭션에서 등록 확정 문자를 잡는다.
// 실제 PostgreSQL + Nest 앱. 합성 매장·손님·번호만 쓴다(절대 규칙 8). 예약은 먼 미래 낮 시각이라 사전 안내와 겹치지 않는다.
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
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'cd'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopId, userId, withPhone, noPhone] = Array.from({ length: 4 }, () => randomUUID());
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) VALUES ($1, '합성 매장', '01000000000')", [shopId]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2)', [shopId, userId]);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES
    ($1, $3, '합성 손님', '01000007777', 'web_manual'), ($2, $3, '합성 번호없음', NULL, 'web_manual')`, [withPhone, noPhone, shopId]);
  class TestModule {}
  Module({ controllers: [AppointmentM1Controller], providers: [DatabaseService, AppointmentM1Service] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'event_log', 'sms_messages', 'appointment', 'customer', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shopId]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

const cookie = 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${userId}:${shopId}`, 600);
async function call(method, path, { body, accept, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'Idempotency-Key': key };
  if (accept) headers.Accept = accept;
  const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
// 먼 미래 낮(서울). 일마다 다른 날을 써서 겹침 경고와 섞이지 않게 한다.
const at = (day) => `2027-03-${day}T14:00:00+09:00`;
const book = (body, opts) => call('POST', '/api/appointments', { body: { durationMin: 60, ...body }, ...opts });
const confirmations = (appointmentId) => admin.query(
  "SELECT status, recipient_phone FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_confirmed'",
  [shopId, appointmentId]).then((r) => r.rows);

test('스위치를 켜고 저장하면 등록 확정 문자 한 통이 잡히고, 같은 키 재전송도 한 통이다(AC-M7-3)', async () => {
  const key = randomUUID();
  const body = { customerId: withPhone, startAt: at('02'), sendConfirmation: true };
  const created = await book(body, { key });
  assert.equal(created.status, 201);
  assert.equal(created.body.confirmationSms.willSend, true);
  assert.equal(created.body.confirmationSms.reason, null);
  const again = await book(body, { key });
  assert.equal(again.body.id, created.body.id);
  assert.deepEqual(await confirmations(created.body.id), [{ status: 'scheduled', recipient_phone: '01000007777' }]);
});

test('끄고 저장하면 안 나가고 이유(turned_off)를 돌려준다. 번호 없는 손님은 예약만 들어간다(D-114)', async () => {
  const off = await book({ customerId: withPhone, startAt: at('03'), sendConfirmation: false });
  assert.deepEqual(off.body.confirmationSms, { willSend: false, reason: 'turned_off', scheduledAt: null });
  assert.deepEqual(await confirmations(off.body.id), []);
  const missing = await book({ customerId: noPhone, startAt: at('04'), sendConfirmation: true });
  assert.equal(missing.status, 201);
  assert.deepEqual(missing.body.confirmationSms, { willSend: false, reason: 'missing_phone', scheduledAt: null });
  assert.deepEqual(await confirmations(missing.body.id), []);
});

test('스위치 칸을 안 보내면 문자를 만들지 않고 응답에도 없다. 공통 응답은 appointment 옆에 confirmationSms를 둔다', async () => {
  const silent = await book({ customerId: withPhone, startAt: at('05') });
  assert.equal(silent.status, 201);
  assert.equal(silent.body.confirmationSms, undefined);
  assert.deepEqual(await confirmations(silent.body.id), []);

  const wrapped = await book({ customerId: withPhone, startAt: at('08'), sendConfirmation: true }, { accept: ENVELOPE });
  assert.deepEqual(Object.keys(wrapped.body.data).sort(), ['appointment', 'confirmationSms', 'warnings']);
  assert.equal(wrapped.body.data.appointment.confirmationSms, undefined);
  assert.equal(wrapped.body.data.confirmationSms.willSend, true);
});

test('스위치 값이 참·거짓이 아니면 422이고 예약은 생기지 않는다. 미리 보기에는 받지 않는다', async () => {
  const bad = await book({ customerId: withPhone, startAt: at('09'), sendConfirmation: 'yes' });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.details.fields, [{ field: 'sendConfirmation', code: 'INVALID_TYPE' }]);
  const preview = await call('POST', '/api/appointments/preview-warnings',
    { body: { startAt: at('09'), durationMin: 60, sendConfirmation: true } });
  assert.equal(preview.status, 422);
  const { rowCount } = await admin.query('SELECT 1 FROM crm.appointment WHERE shop_id = $1 AND start_at = $2', [shopId, at('09')]);
  assert.equal(rowCount, 0);
});

// 시간 옮길 때 변경 확정 문자(D-79, M7-R10): 같은 PATCH 트랜잭션에서 잡는다.
const changes = (appointmentId) => admin.query(
  "SELECT status, rendered_body FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_changed'",
  [shopId, appointmentId]).then((r) => r.rows);

test('예정 예약의 시작 시각을 옮기며 켜면 변경 문자 한 통, 같은 키 재전송도 한 통이다', async () => {
  const created = await book({ customerId: withPhone, startAt: at('10') });
  const key = randomUUID();
  const body = { version: 1, startAt: '2027-03-10T16:00:00+09:00', sendConfirmation: true };
  const moved = await call('PATCH', `/api/appointments/${created.body.id}`, { body, key });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.confirmationSms.willSend, true);
  await call('PATCH', `/api/appointments/${created.body.id}`, { body, key });
  const rows = await changes(created.body.id);
  assert.equal(rows.length, 1);
  assert.match(rows[0].rendered_body, /예약이 .+으로 변경되었습니다/u);
});

test('끄고 옮기면 turned_off, 시각을 안 바꾸면(메모·시술 시간) 스위치를 보내도 문자도 응답 칸도 없다', async () => {
  const created = await book({ customerId: withPhone, startAt: at('11') });
  const id = created.body.id;
  const off = await call('PATCH', `/api/appointments/${id}`, { body: { version: 1, startAt: '2027-03-11T16:00:00+09:00', sendConfirmation: false } });
  assert.deepEqual(off.body.confirmationSms, { willSend: false, reason: 'turned_off', scheduledAt: null });
  const memo = await call('PATCH', `/api/appointments/${id}`, { body: { version: 2, memo: '합성 메모', durationMin: 90, sendConfirmation: true } });
  assert.equal(memo.status, 200);
  assert.equal(memo.body.confirmationSms, undefined);
  assert.deepEqual(await changes(id), []);
});

test('A→B→A로 되돌리면 처음 A 변경 문자는 취소되고 마지막 것 한 통만 남는다. 마지막에 끄고 옮기면 남는 문자가 없다 (#277 리뷰)', async () => {
  const created = await book({ customerId: withPhone, startAt: at('12') });
  const id = created.body.id;
  const move = (version, startAt, sendConfirmation) =>
    call('PATCH', `/api/appointments/${id}`, { body: { version, startAt, sendConfirmation } });
  const A = '2027-03-12T16:00:00+09:00';
  const B = '2027-03-12T18:00:00+09:00';
  assert.equal((await move(1, A, true)).status, 200);
  assert.equal((await move(2, B, true)).status, 200);
  assert.equal((await move(3, A, true)).status, 200);
  const live = async () => (await changes(id)).filter((r) => r.status === 'scheduled');
  const { rows: alive } = await admin.query(`SELECT appointment_start_at FROM crm.sms_messages
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_changed' AND status = 'scheduled'`, [shopId, id]);
  assert.equal(alive.length, 1, '아직 안 나간 변경 문자는 마지막 이동 것 한 통');
  assert.equal(alive[0].appointment_start_at.toISOString(), new Date(A).toISOString());
  assert.equal((await changes(id)).length, 3);

  assert.equal((await move(4, B, false)).body.confirmationSms.reason, 'turned_off');
  assert.equal((await move(5, A, false)).body.confirmationSms.reason, 'turned_off');
  assert.deepEqual(await live(), [], '마지막에 끄면 예전 A 문자도 나가지 않는다');
});
