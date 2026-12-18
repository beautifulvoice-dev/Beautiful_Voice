require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CalendarBlockService } = require('../dist/calendar-blocks/calendar-block.service.js');
const { syncNaverTarget, widen } = require('../dist/naver/naver-planner.js');

// 네이버 작업 계획기(M9 3-2·M9-R6·R7·R11, 070). 손 입력 예약·관리 불가 시간을 저장하면 같은 트랜잭션에서 네이버 작업이 생긴다.
// 합성 매장·손님만 쓴다. 시간은 늘 앞날(2027년)이라 "지난 시간"에 걸리지 않는다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const appointments = new AppointmentM1Service();
const blocks = new CalendarBlockService();
const shops = [];

before(async () => { await admin.connect(); await db.onModuleInit(); });
after(async () => {
  try {
    for (const table of ['event_log', 'naver_job', 'naver_connection', 'sms_messages', 'calendar_block_staff', 'calendar_block', 'appointment', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await db.onModuleDestroy();
    await admin.end();
  }
});

async function shopWith({ writeMode = 'test_account', status = 'connected', consented = true, slotMinutes = 30 } = {}) {
  const shopId = randomUUID();
  const customerId = randomUUID();
  shops.push(shopId);
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 계획 매장')", [shopId]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, '합성 손님', 'web_manual')", [customerId, shopId]);
  if (writeMode !== null) {
    await admin.query(`
      INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at, slot_minutes)
      VALUES ($1, $2, $3, $4, $5, $6, now(), now(), $7)`,
    [shopId, status, writeMode, consented ? 'd'.repeat(64) : null, consented ? new Date() : null,
      status === 'connected' ? `naver/${shopId}/state.enc` : null, slotMinutes]);
  }
  return { shopId, customerId };
}
const jobs = async (shopId) => (await admin.query(`
  SELECT kind, status, reason_code, target_kind, target_version, slot_start_at, slot_end_at, previous_slot_start_at, previous_slot_end_at
    FROM crm.naver_job WHERE shop_id = $1 ORDER BY created_at, id`, [shopId])).rows;
const iso = (d) => d && d.toISOString();
const book = (shopId, customerId, startAt, durationMin = 60) => db.withShop(shopId, (c) => appointments.create(c, shopId,
  { customerId, startAt, durationMin }, 'web_manual'));
/** 실행기가 끝낸 것처럼(성공) 둔다. */
const succeed = (shopId) => admin.query(`UPDATE crm.naver_job SET status = 'running', attempts = 1, lease_until = now() + interval '1 minute'
  WHERE shop_id = $1 AND status = 'queued'`, [shopId]).then(() => admin.query(`
  UPDATE crm.naver_job SET status = 'succeeded', result_code = 'applied', lease_until = NULL, finished_at = clock_timestamp()
   WHERE shop_id = $1 AND status = 'running'`, [shopId]));

test('넓히기: 12:10~13:05는 30분 단위로 12:00~13:30', () => {
  const r = widen({ start: new Date('2027-01-05T03:10:00Z'), end: new Date('2027-01-05T04:05:00Z') }, 30);
  assert.deepEqual([iso(r.start), iso(r.end)], ['2027-01-05T03:00:00.000Z', '2027-01-05T04:30:00.000Z']);
});

test('손 입력 예약: 막기 → 옮기면 옮기기(성공 뒤) → 취소하면 풀기', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await book(shopId, customerId, '2027-01-05T12:10:00+09:00', 50);
  let rows = await jobs(shopId);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].kind, rows[0].status, rows[0].target_kind, iso(rows[0].slot_start_at), iso(rows[0].slot_end_at)],
    ['block_time', 'queued', 'appointment', '2027-01-05T03:00:00.000Z', '2027-01-05T04:00:00.000Z']);
  await succeed(shopId);

  const moved = await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id,
    { version: saved.version, startAt: '2027-01-05T15:00:00+09:00' }));
  rows = await jobs(shopId);
  assert.deepEqual([rows[1].kind, iso(rows[1].slot_start_at), iso(rows[1].previous_slot_start_at), iso(rows[1].previous_slot_end_at)],
    ['move_block', '2027-01-05T06:00:00.000Z', '2027-01-05T03:00:00.000Z', '2027-01-05T04:00:00.000Z']);
  assert.equal(rows[1].target_version, moved.version);
  await succeed(shopId);

  await db.withShop(shopId, (c) => appointments.setStatus(c, shopId, saved.id, { version: moved.version, status: 'cancelled' }));
  rows = await jobs(shopId);
  assert.deepEqual([rows[2].kind, iso(rows[2].slot_start_at), iso(rows[2].slot_end_at)],
    ['release_block', '2027-01-05T06:00:00.000Z', '2027-01-05T07:00:00.000Z']);
});

test('기다리던 작업은 새 계획으로 대체되고, 결국 같아지면 새 작업도 없다', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await book(shopId, customerId, '2027-01-06T12:00:00+09:00');
  const memoOnly = await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id, { version: saved.version, memo: '합성 메모' }));
  assert.equal((await jobs(shopId)).filter((j) => j.status === 'queued').length, 1, '시간이 그대로면 다시 막지 않는다(기다리던 것 대체 후 같은 판 키)');
  await db.withShop(shopId, (c) => appointments.setStatus(c, shopId, saved.id, { version: memoOnly.version, status: 'cancelled' }));
  const rows = await jobs(shopId);
  assert.deepEqual(rows.map((r) => [r.kind, r.status, r.reason_code]).slice(-1)[0], ['block_time', 'superseded', 'newer_state']);
  assert.equal(rows.filter((r) => r.status === 'queued').length, 0, '막은 적이 없으니 풀 것도 없다');
});

test('관리 불가 시간: 만들기 → 고치기(옮기기) → 지우기(풀기)', async () => {
  const { shopId } = await shopWith({ slotMinutes: 60 });
  const created = await db.withShop(shopId, (c) => blocks.create(c, shopId,
    { startAt: '2027-01-07T13:30:00+09:00', endAt: '2027-01-07T15:00:00+09:00', allStaff: true, staffIds: [], memo: null }, 'web_manual'));
  let rows = await jobs(shopId);
  assert.deepEqual([rows[0].kind, rows[0].target_kind, iso(rows[0].slot_start_at), iso(rows[0].slot_end_at)],
    ['block_time', 'calendar_block', '2027-01-07T04:00:00.000Z', '2027-01-07T06:00:00.000Z']);
  await succeed(shopId);
  const updated = await db.withShop(shopId, (c) => blocks.update(c, shopId, created.id, { version: created.version, endAt: '2027-01-07T17:00:00+09:00' }));
  rows = await jobs(shopId);
  assert.equal(rows[1].kind, 'move_block');
  await succeed(shopId);
  await db.withShop(shopId, (c) => blocks.remove(c, shopId, created.id, String(updated.version)));
  rows = await jobs(shopId);
  assert.deepEqual([rows[2].kind, iso(rows[2].slot_start_at), iso(rows[2].slot_end_at)],
    ['release_block', '2027-01-07T04:00:00.000Z', '2027-01-07T08:00:00.000Z']);
});

test('연결 없음·쓰기 꺼짐·동의 전이면 작업을 만들지 않고, 저장은 그대로 된다', async () => {
  for (const options of [{ writeMode: null }, { writeMode: 'off' }, { status: 'not_connected', consented: false }]) {
    const { shopId, customerId } = await shopWith(options);
    const saved = await book(shopId, customerId, '2027-01-08T12:00:00+09:00');
    assert.ok(saved.id);
    assert.deepEqual(await jobs(shopId), []);
  }
});

test('다시 로그인 필요 매장도 작업은 쌓아 둔다(다시 연결되면 돈다)', async () => {
  const { shopId, customerId } = await shopWith({ status: 'connected' });
  await admin.query("UPDATE crm.naver_connection SET status = 'relogin_required', blocked_reason = 'wall_login' WHERE shop_id = $1", [shopId]);
  await book(shopId, customerId, '2027-01-09T12:00:00+09:00');
  assert.deepEqual((await jobs(shopId)).map((j) => j.kind), ['block_time']);
});

test('네이버에서 온 예약: 막지 않고, 시각을 바꾸면 change_booking(번호 이음), 취소하면 cancel_booking', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await db.withShop(shopId, (c) => appointments.create(c, shopId,
    { customerId, startAt: '2027-01-10T12:00:00+09:00', durationMin: 60 }, 'naver'));
  assert.deepEqual(await jobs(shopId), [], '등록만으로는 막지 않는다');
  // 수락 때 요청 확정이 성공했다고 둔다(번호 NB-합성).
  await admin.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at, naver_booking_ref,
      max_attempts, requested_at, deadline_at, status, result_code, finished_at)
    VALUES ($1, 'confirm_request', 'appointment', $2, 1, $3, '2027-01-10T03:00:00Z', 'NB-SYN-1', 2, now(), now(), 'succeeded', 'applied', now())`,
  [shopId, saved.id, `confirm_request:appointment:${saved.id}:1`]);

  const moved = await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id, { version: saved.version, startAt: '2027-01-10T14:00:00+09:00' }));
  let rows = (await admin.query("SELECT kind, slot_start_at, previous_slot_start_at, naver_booking_ref FROM crm.naver_job WHERE shop_id = $1 AND status = 'queued'", [shopId])).rows;
  assert.deepEqual(rows.map((r) => [r.kind, iso(r.slot_start_at), iso(r.previous_slot_start_at), r.naver_booking_ref]),
    [['change_booking', '2027-01-10T05:00:00.000Z', '2027-01-10T03:00:00.000Z', 'NB-SYN-1']]);

  await db.withShop(shopId, (c) => appointments.setStatus(c, shopId, saved.id, { version: moved.version, status: 'cancelled' }));
  rows = (await admin.query("SELECT kind, status, slot_start_at FROM crm.naver_job WHERE shop_id = $1 AND kind <> 'confirm_request' ORDER BY created_at", [shopId])).rows;
  assert.deepEqual(rows.map((r) => [r.kind, r.status, iso(r.slot_start_at)]), [
    ['change_booking', 'superseded', '2027-01-10T05:00:00.000Z'],
    ['cancel_booking', 'queued', '2027-01-10T03:00:00.000Z'],
  ], '변경이 아직 안 됐으니 네이버가 아는 시각(12:00)의 예약을 취소한다');
});

test('네이버에서 온 예약: 확정 전(요청 확정 대기)에는 변경 작업을 만들지 않는다', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await db.withShop(shopId, (c) => appointments.create(c, shopId,
    { customerId, startAt: '2027-01-11T12:00:00+09:00', durationMin: 60 }, 'naver'));
  await admin.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
      max_attempts, requested_at, deadline_at)
    VALUES ($1, 'confirm_request', 'appointment', $2, 1, $3, '2027-01-11T03:00:00Z', 2, now(), now() + interval '4 minutes')`,
  [shopId, saved.id, `confirm_request:appointment:${saved.id}:1`]);
  await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id, { version: saved.version, startAt: '2027-01-11T15:00:00+09:00' }));
  assert.deepEqual((await jobs(shopId)).map((j) => [j.kind, j.status]), [['confirm_request', 'queued']]);
});

test('네이버에서 온 예약: 작업 기록이 없으면 바꾸기 직전 시각을 네이버가 아는 시각으로 본다', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await db.withShop(shopId, (c) => appointments.create(c, shopId,
    { customerId, startAt: '2027-01-12T12:00:00+09:00', durationMin: 60 }, 'naver'));
  await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id, { version: saved.version, startAt: '2027-01-12T13:00:00+09:00' }));
  const rows = await jobs(shopId);
  assert.deepEqual(rows.map((r) => [r.kind, iso(r.slot_start_at), iso(r.previous_slot_start_at)]),
    [['change_booking', '2027-01-12T04:00:00.000Z', '2027-01-12T03:00:00.000Z']]);
});

test('미래에 막은 예약을 지난 시각으로 옮기면 옮기기가 아니라 풀기(지난 구간은 막지 않는다, #316 Codex P2)', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await book(shopId, customerId, '2027-01-07T12:00:00+09:00');
  await succeed(shopId);
  const past = new Date(Date.now() - 3 * 86_400_000);
  await db.withShop(shopId, (c) => appointments.update(c, shopId, saved.id, { version: saved.version, startAt: past.toISOString() }));
  const rows = await jobs(shopId);
  assert.deepEqual([rows[1].kind, iso(rows[1].slot_start_at), iso(rows[1].slot_end_at), rows[1].previous_slot_start_at],
    ['release_block', '2027-01-07T03:00:00.000Z', '2027-01-07T04:00:00.000Z', null]);
});

test('네이버에서 온 예약을 되돌리면(voided) 네이버 예약은 그대로 둔다(DEC-213)', async () => {
  const { shopId, customerId } = await shopWith();
  const saved = await db.withShop(shopId, (c) => appointments.create(c, shopId,
    { customerId, startAt: '2027-01-11T12:00:00+09:00', durationMin: 60 }, 'naver'));
  await admin.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at, naver_booking_ref,
      max_attempts, requested_at, deadline_at, status, result_code, finished_at)
    VALUES ($1, 'confirm_request', 'appointment', $2, 1, $3, '2027-01-11T03:00:00Z', 'NB-SYN-2', 2, now(), now(), 'succeeded', 'applied', now())`,
  [shopId, saved.id, `confirm_request:appointment:${saved.id}:1`]);
  await admin.query("UPDATE crm.appointment SET status = 'voided' WHERE shop_id = $1 AND id = $2", [shopId, saved.id]);
  await db.withShop(shopId, (c) => syncNaverTarget(c, shopId, { kind: 'appointment', id: saved.id }));
  assert.deepEqual((await jobs(shopId)).map((j) => j.kind), ['confirm_request'], '취소 작업을 만들지 않는다');
});
