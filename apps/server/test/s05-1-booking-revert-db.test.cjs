// S05-1 카드 수락 예약 24시간 되돌리기 — 예약 쪽(설계 24 §7 O1~O3) — 실제 PostgreSQL + Nest 앱. 합성 데이터만(절대 규칙 8).
// 수용 기준: D-118·M6-R25·ST-M6-43·ST-M6-44·AC-M6-8.
// - 등록(revertible)이면 DB 시각 + 24시간 기한, 손 입력은 대상 아님
// - 24시간 안 + scheduled + 손님·시작·시술·정리·담당자가 등록 때와 같으면 voided. 메뉴·메모만 고친 것은 막지 않음(D3-B)
// - 상태를 한 번이라도 바꿨다면(완료→예정, 취소→예정) 지금 scheduled여도 TARGET_CHANGED
// - 판정 순서: VERSION_CONFLICT → NO_CHANGE → UNDO_BLOCKED(NOT_REVERTIBLE → TARGET_CHANGED → EXPIRED)
// - 문자 정리(settleSms)는 같은 트랜잭션: 실패하면 예약도 그대로
// - voided는 revert 옵션(settleSms)을 넘긴 호출만. 지금 PATCH는 닫혀 있다(422)
// - 되돌리기 목록(GET ?revertible=true): 판정이 같고, 기한 내림차순·커서, 매장 격리
// - bv_app은 revertible_until을 UPDATE할 수 없다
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
const database = new DatabaseService();
const service = new AppointmentM1Service();
const [shopA, shopB, userA, userB, customer1, customer2, customerB, staff1, staff2, staffB, menu1] =
  Array.from({ length: 11 }, () => randomUUID());
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
let app;
let base;
let day = 0;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic RA'), ($2, 'Synthetic RB')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES
    ($1, $4, '합성 고객1', 'web_manual'), ($2, $4, '합성 고객2', 'web_manual'), ($3, $5, '합성 고객B', 'web_manual')`,
  [customer1, customer2, customerB, shopA, shopB]);
  await admin.query(`INSERT INTO crm.staff (id, shop_id, name) VALUES ($1, $4, 'S1'), ($2, $4, 'S2'), ($3, $5, 'SB')`,
    [staff1, staff2, staffB, shopA, shopB]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name) VALUES ($1, $2, '합성 관리')", [menu1, shopA]);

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
    for (const table of ['idempotency_key', 'action_logs', 'action_cards', 'sms_messages', 'appointment_m1', 'staff', 'menu', 'customer', 'shop_settings', 'user_membership']) {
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

const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);

async function call(method, path, { cookie = ownerA, body, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie, Accept: ENVELOPE };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** 매장 A 예약 하나(겹치지 않게 날마다 하나). revertible이면 카드 수락처럼 등록한다. */
async function book({ revertible = true, shop = shopA, customerId = customer1, staffId = staff1 } = {}) {
  day += 1;
  const startAt = new Date(Date.UTC(2027, 0, 1, 2) + day * 86_400_000).toISOString();
  const saved = await database.withShop(shop, (tx) => service.create(
    tx, shop, { customerId, staffId, startAt, durationMin: 60 }, 'sms', null, { revertible }));
  return saved;
}

const noWarnings = async () => [];
const revert = (id, version, settleSms = noWarnings, shop = shopA) => database.withShop(shop, (tx) =>
  service.setStatus(tx, shop, id, { version, status: 'voided' }, { revert: { settleSms } }));
const update = (id, version, fields) => database.withShop(shopA, (tx) => service.update(tx, shopA, id, { version, ...fields }));
const statusOf = async (id) => (await admin.query('SELECT status, version FROM crm.appointment_m1 WHERE id = $1', [id])).rows[0];
/** 관리자 연결로 기한을 지금 + interval로 옮긴다(UPDATE라 version이 1 오른다 — 다섯 칸은 그대로). */
const moveDeadline = async (id, interval) => (await admin.query(
  'UPDATE crm.appointment_m1 SET revertible_until = clock_timestamp() + $2::interval WHERE id = $1 RETURNING version, revertible_until',
  [id, interval])).rows[0];

async function rejects(promise, status, code, reason) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (reason !== undefined) assert.equal(error.details.reason, reason);
    return true;
  });
}

test('O1: 카드 수락처럼 등록하면 DB 시각 + 24시간 기한, 손 입력은 NULL(대상 아님)', async () => {
  const card = await book();
  const manual = await book({ revertible: false });
  const { rows } = await admin.query(`SELECT id, revertible_until IS NOT NULL AS has,
      revertible_until BETWEEN created_at + interval '24 hours' AND created_at + interval '24 hours 1 minute' AS about_24h
    FROM crm.appointment_m1 WHERE id = ANY($1)`, [[card.id, manual.id]]);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([byId[card.id].has, byId[card.id].about_24h], [true, true]);
  assert.equal(byId[manual.id].has, false);
  assert.equal(card.revertibleUntil, undefined, '쓰기 응답 Appointment에는 칸이 없다');
});

test('AC-M6-8: 23시간 뒤(기한 1시간 남음) 되돌리면 voided, 문자 정리는 같은 트랜잭션에서 경고를 더한다', async () => {
  const a = await book();
  const { version } = await moveDeadline(a.id, '1 hour');
  const calls = [];
  const settleSms = async (tx, shopId, appointmentId) => {
    const { rows: [row] } = await tx.query('SELECT status FROM crm.appointment_m1 WHERE id = $1', [appointmentId]);
    calls.push([shopId, appointmentId, row.status]);
    return [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [randomUUID()] }];
  };
  // 대기 중인 사전 안내와 대기 완료 카드 — 되돌리면 사전 안내는 cancelled, 카드는 dismissed(status_changed)로 닫힌다.
  const { rows: [sms] } = await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, operation_key, kind,
      status, scheduled_at, appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, claimed_at, quota_reserved_at)
    VALUES ($1, $2, $3, $4, 'pre_visit_auto', 'scheduled', $5, $5, '01000001234', 'Synthetic SMS', 13, 'SMS', null, null) RETURNING id`,
  [shopA, customer1, a.id, `synthetic-pre-visit-${a.id}`, a.startAt]);
  const cardId = randomUUID();
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at,
      appointment_start_at, appointment_duration_min) VALUES ($1, $2, $3, $4, $5, now(), $6, 60)`,
  [cardId, shopA, customer1, a.id, version, a.startAt]);
  const result = await revert(a.id, version, settleSms);
  assert.equal(result.status, 'voided');
  assert.equal(result.version, version + 1);
  assert.deepEqual(calls, [[shopA, a.id, 'voided']]);
  assert.deepEqual(result.warnings.map((w) => w.code), ['BOOKING_SMS_CANCELLED']);
  assert.deepEqual(await statusOf(a.id), { status: 'voided', version: version + 1 });
  const { rows: [smsAfter] } = await admin.query('SELECT status FROM crm.sms_messages WHERE id = $1', [sms.id]);
  assert.equal(smsAfter.status, 'cancelled');
  const { rows: [cardAfter] } = await admin.query('SELECT status, dismiss_reason FROM crm.action_cards WHERE id = $1', [cardId]);
  assert.deepEqual(cardAfter, { status: 'dismissed', dismiss_reason: 'status_changed' });
});

test('기한 경계: 1초 남으면 되고, 지났으면 409 UNDO_BLOCKED EXPIRED(details는 reason만), 아무것도 안 바뀜', async () => {
  const ok = await book();
  const okMoved = await moveDeadline(ok.id, '1 second');
  assert.equal((await revert(ok.id, okMoved.version)).status, 'voided');

  const late = await book();
  const moved = await moveDeadline(late.id, '-1 minute');
  await assert.rejects(revert(late.id, moved.version), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'UNDO_BLOCKED');
    assert.deepEqual(error.details, { reason: 'EXPIRED' });
    return true;
  });
  assert.deepEqual(await statusOf(late.id), { status: 'scheduled', version: moved.version });
});

test('손 입력 예약은 409 NOT_REVERTIBLE', async () => {
  const manual = await book({ revertible: false });
  await rejects(revert(manual.id, 1), 409, 'UNDO_BLOCKED', 'NOT_REVERTIBLE');
});

test('ST-M6-44(D3-B): 손님·시작·시술·정리·담당자 중 하나라도 바뀌었거나 scheduled가 아니면 TARGET_CHANGED', async () => {
  const changes = [
    { customerId: customer2 }, { startAt: '2027-06-01T03:00:00.000Z' }, { durationMin: 90 }, { cleanupMin: 10 }, { staffId: staff2 },
  ];
  for (const fields of changes) {
    const a = await book();
    const edited = await update(a.id, a.version, fields);
    await rejects(revert(a.id, edited.version), 409, 'UNDO_BLOCKED', 'TARGET_CHANGED');
    assert.equal((await statusOf(a.id)).status, 'scheduled', JSON.stringify(fields));
  }
  for (const status of ['cancelled', 'completed', 'no_show']) {
    const a = await book();
    const closed = await database.withShop(shopA, (tx) => service.setStatus(tx, shopA, a.id, { version: a.version, status }));
    await rejects(revert(a.id, closed.version), 409, 'UNDO_BLOCKED', 'TARGET_CHANGED');
  }
});

test('완료→예정→되돌리기 = 409 TARGET_CHANGED (취소→예정도 같이 막는다)', async () => {
  for (const status of ['completed', 'cancelled']) {
    const a = await book();
    const closed = await database.withShop(shopA, (tx) => service.setStatus(tx, shopA, a.id, { version: a.version, status }));
    const back = await database.withShop(shopA, (tx) => service.setStatus(tx, shopA, a.id, { version: closed.version, status: 'scheduled' }));
    assert.equal(back.status, 'scheduled');
    await rejects(revert(a.id, back.version), 409, 'UNDO_BLOCKED', 'TARGET_CHANGED');
    const listed = await call('GET', '/api/appointments?revertible=true&limit=100');
    assert.ok(!listed.body.data.appointments.some((x) => x.id === a.id), `${status}→scheduled는 목록에서도 빠진다`);
  }
});

test('D3-B: 빈 메뉴 채우기·메모는 막지 않는다 — 목록에 남고 되돌릴 수 있다', async () => {
  const a = await book();
  const edited = await update(a.id, a.version, { menuId: menu1, memo: '합성 메모' });
  const listed = await call('GET', '/api/appointments?revertible=true&limit=100');
  assert.ok(listed.body.data.appointments.some((x) => x.id === a.id && x.version === edited.version));
  assert.equal((await revert(a.id, edited.version)).status, 'voided');
});

test('한 번만: 낡은 version은 VERSION_CONFLICT, 다시 읽은 version은 NO_CHANGE, 동시에 둘이면 하나만', async () => {
  const a = await book();
  await revert(a.id, a.version);
  await rejects(revert(a.id, a.version), 409, 'VERSION_CONFLICT');
  await rejects(revert(a.id, a.version + 1), 409, 'NO_CHANGE');

  const b = await book();
  const results = await Promise.allSettled([revert(b.id, b.version), revert(b.id, b.version)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'VERSION_CONFLICT');
});

test('문자 정리가 실패하면 예약도 scheduled 그대로(한 트랜잭션)', async () => {
  const a = await book();
  const settleSms = async () => { throw new Error('synthetic settle failure'); };
  await assert.rejects(revert(a.id, a.version, settleSms), /synthetic settle failure/);
  assert.deepEqual(await statusOf(a.id), { status: 'scheduled', version: a.version });
});

test('voided는 revert 옵션을 넘긴 호출만: 기본 호출과 지금 PATCH는 422 status INVALID_STATUS', async () => {
  const a = await book();
  await assert.rejects(database.withShop(shopA, (tx) => service.setStatus(tx, shopA, a.id, { version: a.version, status: 'voided' })),
    (error) => error.status === 422 && error.details.fields.some((f) => f.field === 'status' && f.code === 'INVALID_STATUS'));
  const res = await call('PATCH', `/api/appointments/${a.id}`, { body: { version: a.version, status: 'voided' } });
  assert.equal(res.status, 422);
  assert.deepEqual(res.body.error.details.fields, [{ field: 'status', code: 'INVALID_STATUS' }]);
  assert.equal((await statusOf(a.id)).status, 'scheduled');
});

test('다른 매장 예약은 404(존재를 숨김)', async () => {
  const other = await book({ shop: shopB, customerId: customerB, staffId: staffB });
  await rejects(revert(other.id, other.version), 404, 'NOT_FOUND');
});

test('되돌리기 목록: 대상만, 기한 내림차순·커서, revertibleUntil, 매장 격리, 잘못된 쿼리는 422', async () => {
  await admin.query("UPDATE crm.appointment_m1 SET status = 'cancelled' WHERE shop_id = $1 AND status = 'scheduled'", [shopA]);
  const [first, second, third] = [await book(), await book(), await book()];
  await moveDeadline(first.id, '3 hours');
  await moveDeadline(second.id, '2 hours');
  await moveDeadline(third.id, '-1 minute'); // 기한 지남 → 빠짐
  await book({ revertible: false }); // 손 입력 → 빠짐
  await book({ shop: shopB, customerId: customerB, staffId: staffB }); // 다른 매장 → 빠짐

  const page1 = await call('GET', '/api/appointments?revertible=true&limit=1');
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.body.data.appointments.map((x) => x.id), [first.id]);
  assert.match(page1.body.data.appointments[0].revertibleUntil, /Z$/);
  assert.ok(page1.body.data.nextCursor);
  const page2 = await call('GET', `/api/appointments?revertible=true&limit=1&cursor=${page1.body.data.nextCursor}`);
  assert.deepEqual(page2.body.data.appointments.map((x) => x.id), [second.id]);
  assert.equal(page2.body.data.nextCursor, null);

  const mixed = await call('GET', '/api/appointments?revertible=true&from=2027-01-01&to=2027-01-02');
  assert.equal(mixed.status, 422);
  assert.deepEqual(mixed.body.error.details.fields, [{ field: 'from', code: 'NOT_ALLOWED' }, { field: 'to', code: 'NOT_ALLOWED' }]);
  const wrong = await call('GET', '/api/appointments?revertible=false');
  assert.equal(wrong.status, 422);
  assert.deepEqual(wrong.body.error.details.fields, [{ field: 'revertible', code: 'INVALID_VALUE' }]);
});

test('bv_app은 revertible_until을 UPDATE할 수 없다(기한을 늘리지 못함)', async () => {
  const a = await book();
  await assert.rejects(database.withShop(shopA, (tx) => tx.query(
    "UPDATE crm.appointment_m1 SET revertible_until = clock_timestamp() + interval '10 days' WHERE shop_id = $1 AND id = $2", [shopA, a.id])),
  (error) => error.code === '42501');
});
