const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { Pool } = require('pg');
const { cancelPendingBookingChanges, planBookingChange, planBookingConfirmation } = require('../dist/sms/booking-confirmation.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');

// J2 등록 확정 문자(M7-F1, S5-R4·R7, M7-R4·R5, 부록 91.1). 합성 매장·손님·번호만 쓴다. 시각은 서울(+09:00).
const pool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
after(() => pool.end());
const kst = (text) => new Date(`${text}+09:00`);
const phone = '01000005555';

async function as(role, shopId, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    if (shopId) await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const systemDb = { withSystem: (run) => as('bv_system', null, run) };

async function fixture(t, { startAt, customerPhone = phone, optOut = false } = {}) {
  const [shopId, customerId, appointmentId] = Array.from({ length: 3 }, () => randomUUID());
  t.after(async () => {
    for (const table of ['event_log', 'sms_messages', 'appointment', 'customer']) {
      await pool.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shopId]);
    }
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 매장')", [shopId]);
  await pool.query("UPDATE crm.shop SET owner_contact_phone = '01000000000' WHERE id = $1", [shopId]);
  await pool.query(`UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{confirm_booking,body}',
    to_jsonb('[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약되었습니다. 감사합니다.'::text)) WHERE id = $1`, [shopId]);
  await pool.query(`INSERT INTO crm.customer (id, shop_id, name, phone, sms_opt_out, created_source)
    VALUES ($1, $2, '합성 손님', $3, $4, 'web_manual')`, [customerId, shopId, customerPhone, optOut]);
  await pool.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, 60, 'web_manual')`, [appointmentId, shopId, customerId, startAt]);
  const plan = (options) => as('bv_app', shopId, (client) => planBookingConfirmation(client, shopId, appointmentId, options));
  const rows = () => pool.query(`SELECT status, scheduled_at, quiet_hour_adjusted, rendered_body, recipient_phone
    FROM crm.sms_messages WHERE shop_id = $1 AND kind = 'booking_confirmed'`, [shopId]).then((r) => r.rows);
  const reasons = () => pool.query(`SELECT result_code, reason_code FROM crm.event_log
    WHERE shop_id = $1 AND event_type = 'booking_confirmation' ORDER BY recorded_at`, [shopId]).then((r) => r.rows);
  return { shopId, customerId, appointmentId, plan, rows, reasons };
}

test('낮에 수락하면 바로 한 통 — 부록 91.1 문구 끝에 원장 번호, 두 번 불러도 한 통(AC-S5-1)', async (t) => {
  const f = await fixture(t, { startAt: kst('2026-12-12T15:00:00') });
  const now = kst('2026-12-10T15:00:00');
  assert.deepEqual(await f.plan({ send: true, now }), { willSend: true, reason: null, scheduledAt: null });
  assert.deepEqual(await f.plan({ send: true, now }), { willSend: true, reason: null, scheduledAt: null });
  const [row, ...rest] = await f.rows();
  assert.equal(rest.length, 0);
  assert.equal(row.status, 'scheduled');
  assert.equal(row.rendered_body, '[합성 매장] 합성 손님님, 12월 12일(토) 오후 3시 예약되었습니다. 감사합니다.\n문의 010-0000-0000');
  assert.equal(row.recipient_phone, phone);
});

test('밤(23:00)에 수락하면 다음 날 08:00(S5-R4), 예약이 그 전에 시작하면 건너뛰고 이유를 남긴다(AC-M7-6)', async (t) => {
  const night = kst('2026-12-10T23:00:00');
  const later = await fixture(t, { startAt: kst('2026-12-12T15:00:00') });
  assert.deepEqual(await later.plan({ send: true, now: night }),
    { willSend: true, reason: null, scheduledAt: kst('2026-12-11T08:00:00').toISOString() });
  assert.equal((await later.rows())[0].quiet_hour_adjusted, true);

  const early = await fixture(t, { startAt: kst('2026-12-11T07:30:00') });
  assert.deepEqual(await early.plan({ send: true, now: night }), { willSend: false, reason: 'starts_before_send', scheduledAt: null });
  assert.equal((await early.rows())[0].status, 'skipped_last_minute');
  assert.deepEqual(await early.reasons(), [{ result_code: 'skipped', reason_code: 'starts_before_send' }]);
});

test('같은 예약의 사전 안내가 30분 안에 나가면 확정 문자는 건너뛴다(AC-M7-5, D-115)', async (t) => {
  const f = await fixture(t, { startAt: kst('2026-12-11T11:00:00') });
  const now = kst('2026-12-10T15:00:00');
  await pool.query(`INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
      appointment_start_at, recipient_phone, rendered_body, byte_length, message_type)
    VALUES ($1, $2::uuid, $3, 'pre-' || $2::text, 'pre_visit_auto', 'scheduled', $4, $5, $6, '합성 사전 안내', 20, 'SMS')`,
  [f.shopId, f.appointmentId, f.customerId, new Date(now.getTime() + 20 * 60_000), kst('2026-12-11T11:00:00'), phone]);
  assert.deepEqual(await f.plan({ send: true, now }), { willSend: false, reason: 'pre_visit_soon', scheduledAt: null });
});

test('끔·번호 없음·유선·수신 거부·원장 번호 없음은 만들지 않고 이유만 돌려준다', async (t) => {
  const startAt = kst('2026-12-12T15:00:00');
  const now = kst('2026-12-10T15:00:00');
  const off = await fixture(t, { startAt });
  assert.equal((await off.plan({ send: false, now })).reason, 'turned_off');
  assert.equal((await (await fixture(t, { startAt, customerPhone: null })).plan({ send: true, now })).reason, 'missing_phone');
  assert.equal((await (await fixture(t, { startAt, customerPhone: '0212345678' })).plan({ send: true, now })).reason, 'landline');
  assert.equal((await (await fixture(t, { startAt, optOut: true })).plan({ send: true, now })).reason, 'opted_out');
  const noOwner = await fixture(t, { startAt });
  await pool.query('UPDATE crm.shop SET owner_contact_phone = NULL WHERE id = $1', [noOwner.shopId]);
  assert.equal((await noOwner.plan({ send: true, now })).reason, 'missing_owner_phone');
  for (const f of [off, noOwner]) assert.deepEqual(await f.rows(), []);
});

test('이름을 [비우기]로 확인한 수락은 "{고객 이름}님, " 없이 보낸다(AC-M7-16), 원장 음성 반영은 10분 뒤(D-35)', async (t) => {
  const f = await fixture(t, { startAt: kst('2026-12-12T15:00:00') });
  const now = kst('2026-12-10T15:00:00');
  assert.deepEqual(await f.plan({ send: true, now, omitCustomerName: true, aiAppliedAt: now }),
    { willSend: true, reason: null, scheduledAt: new Date(now.getTime() + 10 * 60_000).toISOString() });
  assert.equal((await f.rows())[0].rendered_body, '[합성 매장] 12월 12일(토) 오후 3시 예약되었습니다. 감사합니다.\n문의 010-0000-0000');
});

test('발송: 번호당 4통이 찬 번호에도 확정 문자는 나간다(D-72), 예약이 바뀌었으면 보내지 않는다', async (t) => {
  const f = await fixture(t, { startAt: new Date(Date.now() + 3 * 24 * 3_600_000) });
  // 오늘 같은 번호로 이미 4통이 나갔다(사전 안내 4통, 합성).
  for (let i = 0; i < 4; i++) {
    await pool.query(`INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
        appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, quota_reserved_at, claimed_at)
      VALUES ($1, $2, $3, $4, 'pre_visit_auto', 'sent', now(), now(), $5, '합성', 6, 'SMS', now(), now())`,
    [f.shopId, f.appointmentId, f.customerId, `sent-${i}`, phone]);
  }
  const daytime = kst(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) + 'T12:00:00');
  await f.plan({ send: true, now: daytime });
  const due = (shopId) => pool.query("UPDATE crm.sms_messages SET scheduled_at = $2::timestamptz - interval '1 minute' WHERE shop_id = $1 AND kind = 'booking_confirmed'", [shopId, daytime]);
  await due(f.shopId);
  const sent = [];
  await dispatchSmsForShop(systemDb, f.shopId, async (m) => { sent.push(m); return { status: 'sent', providerId: `synthetic-${m.id}` }; },
    { clock: () => daytime, testRecipient: phone });
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /예약되었습니다/);
  assert.equal((await f.rows())[0].status, 'sent');

  const moved = await fixture(t, { startAt: new Date(Date.now() + 3 * 24 * 3_600_000) });
  await moved.plan({ send: true, now: daytime });
  await pool.query("UPDATE crm.appointment SET start_at = start_at + interval '1 hour' WHERE id = $1", [moved.appointmentId]);
  await due(moved.shopId);
  await dispatchSmsForShop(systemDb, moved.shopId, async () => assert.fail('바뀐 예약에는 보내지 않는다'), { clock: () => daytime, testRecipient: phone });
  assert.equal((await moved.rows())[0].status, 'cancelled');
});

test('이름에 문자로 못 보내는 글자(이모지)가 있으면 원장 번호 없음이 아니라 unsendable_text로 건너뛴다 (#254 리뷰)', async (t) => {
  const f = await fixture(t, { startAt: kst('2026-12-12T15:00:00') });
  await pool.query("UPDATE crm.customer SET name = '합성 손님😀' WHERE id = $1", [f.customerId]);
  assert.deepEqual(await f.plan({ send: true, now: kst('2026-12-10T15:00:00') }),
    { willSend: false, reason: 'unsendable_text', scheduledAt: null });
  assert.deepEqual(await f.rows(), []);
  assert.deepEqual(await f.reasons(), [{ result_code: 'skipped', reason_code: 'unsendable_text' }]);
});

test('건너뛴 예약을 다시 불러도 "보냄"이라 답하거나 queued를 남기지 않는다 (#254 리뷰)', async (t) => {
  const early = await fixture(t, { startAt: kst('2026-12-11T07:30:00') });
  const night = kst('2026-12-10T23:00:00');
  const skipped = { willSend: false, reason: 'starts_before_send', scheduledAt: null };
  assert.deepEqual(await early.plan({ send: true, now: night }), skipped);
  assert.deepEqual(await early.plan({ send: true, now: night }), { willSend: false, reason: null, scheduledAt: null });
  assert.deepEqual(await early.reasons(), [{ result_code: 'skipped', reason_code: 'starts_before_send' }]);

  const later = await fixture(t, { startAt: kst('2026-12-12T15:00:00') });
  const morning = { willSend: true, reason: null, scheduledAt: kst('2026-12-11T08:00:00').toISOString() };
  assert.deepEqual(await later.plan({ send: true, now: night }), morning);
  assert.deepEqual(await later.plan({ send: true, now: night }), morning, '밤에 다시 불러도 같은 08:00');
  assert.deepEqual(await later.reasons(), [{ result_code: 'queued', reason_code: null }]);
});

test('발송 워커: 밤(21:30)에 차례가 온 확정 문자는 다음 날 08:00으로 미루고, 그 사이 예약이 시작하면(02:00 → 07:30) 건너뛴다 (#254 리뷰)', async (t) => {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  const tomorrow = new Date(kst(`${today}T12:00:00`).getTime() + 24 * 3_600_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  const noon = kst(`${today}T12:00:00`);
  const dueAt = (f, clock) => pool.query(
    "UPDATE crm.sms_messages SET scheduled_at = $2::timestamptz - interval '1 minute' WHERE shop_id = $1 AND kind = 'booking_confirmed'", [f.shopId, clock]);
  const never = async () => assert.fail('밤에는 보내지 않는다');

  const later = await fixture(t, { startAt: new Date(noon.getTime() + 3 * 24 * 3_600_000) });
  await later.plan({ send: true, now: noon });
  const evening = kst(`${today}T21:30:00`);
  await dueAt(later, evening);
  await dispatchSmsForShop(systemDb, later.shopId, never, { clock: () => evening, testRecipient: phone });
  const [deferred] = await later.rows();
  assert.equal(deferred.status, 'scheduled');
  assert.equal(deferred.scheduled_at.toISOString(), kst(`${tomorrow}T08:00:00`).toISOString());

  const early = await fixture(t, { startAt: kst(`${tomorrow}T07:30:00`) });
  await early.plan({ send: true, now: noon });
  const lateNight = kst(`${tomorrow}T02:00:00`);
  await dueAt(early, lateNight);
  await dispatchSmsForShop(systemDb, early.shopId, never, { clock: () => lateNight, testRecipient: phone });
  assert.equal((await early.rows())[0].status, 'skipped_last_minute');
});

test('발송 워커: 매장이 오늘 100통을 채웠으면 확정 문자는 막고(blocked_rate_limited) 보내지 않는다 (#254 리뷰)', async (t) => {
  const f = await fixture(t, { startAt: new Date(Date.now() + 3 * 24 * 3_600_000) });
  const daytime = kst(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) + 'T12:00:00');
  // 오늘 이 매장에서 다른 번호들로 100통이 나갔다(합성).
  await pool.query(`INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
      appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, quota_reserved_at, claimed_at)
    SELECT $1, $2, $3, 'quota-' || n, 'pre_visit_auto', 'sent', $4, $4, lpad((1000000000 + n)::text, 11, '0'), '합성', 6, 'SMS', $4, $4
      FROM generate_series(1, 100) AS n`, [f.shopId, f.appointmentId, f.customerId, new Date(daytime.getTime() - 3_600_000)]);
  await f.plan({ send: true, now: daytime });
  await pool.query("UPDATE crm.sms_messages SET scheduled_at = $2::timestamptz - interval '1 minute' WHERE shop_id = $1 AND kind = 'booking_confirmed'", [f.shopId, daytime]);
  await dispatchSmsForShop(systemDb, f.shopId, async () => assert.fail('한도를 넘으면 보내지 않는다'), { clock: () => daytime, testRecipient: phone });
  assert.equal((await f.rows())[0].status, 'blocked_rate_limited');
});

test('변경 확정 문자(D-79·M7-R10): 같은 판에 두 번 불러도 한 통, 다시 옮기면 새 통. 발송은 지금 시각 문자만, 번호당 4통 밖(AC-M7-12)', async (t) => {
  const f = await fixture(t, { startAt: new Date(Date.now() + 3 * 24 * 3_600_000) });
  const daytime = kst(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) + 'T12:00:00');
  const change = () => as('bv_app', f.shopId, (client) => planBookingChange(client, f.shopId, f.appointmentId, { send: true, now: daytime }));
  const changes = () => pool.query(`SELECT status, rendered_body FROM crm.sms_messages WHERE shop_id = $1 AND kind = 'booking_changed'
    ORDER BY appointment_start_at`, [f.shopId]).then((r) => r.rows);
  for (let i = 0; i < 4; i++) {
    await pool.query(`INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
        appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, quota_reserved_at, claimed_at)
      VALUES ($1, $2, $3, $4, 'pre_visit_auto', 'sent', now(), now(), $5, '합성', 6, 'SMS', now(), now())`,
    [f.shopId, f.appointmentId, f.customerId, `sent-${i}`, phone]);
  }
  await pool.query("UPDATE crm.appointment SET start_at = start_at + interval '1 hour' WHERE id = $1", [f.appointmentId]);
  assert.deepEqual(await change(), { willSend: true, reason: null, scheduledAt: null });
  assert.deepEqual(await change(), { willSend: true, reason: null, scheduledAt: null });
  assert.equal((await changes()).length, 1);
  await pool.query("UPDATE crm.appointment SET start_at = start_at + interval '1 hour' WHERE id = $1", [f.appointmentId]);
  await change();
  assert.equal((await changes()).length, 2);
  assert.match((await changes())[1].rendered_body, /^\[합성 매장\] 합성 손님님, 예약이 .+으로 변경되었습니다\.\n문의 010-0000-0000$/u);

  await pool.query("UPDATE crm.sms_messages SET scheduled_at = $2::timestamptz - interval '1 minute' WHERE shop_id = $1 AND kind = 'booking_changed'", [f.shopId, daytime]);
  const sent = [];
  await dispatchSmsForShop(systemDb, f.shopId, async (m) => { sent.push(m); return { status: 'sent', providerId: `synthetic-${m.id}` }; },
    { clock: () => daytime, testRecipient: phone });
  assert.equal(sent.length, 1, '옛 시각 변경 문자는 취소, 지금 시각 문자만');
  assert.deepEqual((await changes()).map((r) => r.status), ['cancelled', 'sent']);
  const { rows: events } = await pool.query(`SELECT result_code FROM crm.event_log WHERE shop_id = $1 AND event_type = 'booking_change_confirmation'`, [f.shopId]);
  assert.deepEqual(events.map((e) => e.result_code), ['queued', 'queued']);
});

test('등록 문자가 밤이라 미뤄진 사이 A→B→A로 옮기면 손님에게는 마지막 변경 문자 한 통만 간다. 마지막에 끄면 등록 문자 한 통 (#277 해나 리뷰)', async (t) => {
  for (const lastOn of [true, false]) {
    const f = await fixture(t, { startAt: new Date(Date.now() + 3 * 24 * 3_600_000) });
    const daytime = kst(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) + 'T12:00:00');
    await f.plan({ send: true, now: daytime });
    const change = (send) => as('bv_app', f.shopId, async (client) => {
      await cancelPendingBookingChanges(client, f.shopId, f.appointmentId);
      return planBookingChange(client, f.shopId, f.appointmentId, { send, now: daytime });
    });
    const move = (sql) => pool.query(`UPDATE crm.appointment SET start_at = start_at ${sql}, version = version + 1 WHERE id = $1`, [f.appointmentId]);
    await move("+ interval '1 hour'");
    await change(true);
    await move("- interval '1 hour'");
    await change(lastOn);
    await pool.query("UPDATE crm.sms_messages SET scheduled_at = $2::timestamptz - interval '1 minute' WHERE shop_id = $1 AND status = 'scheduled'", [f.shopId, daytime]);
    const sent = [];
    await dispatchSmsForShop(systemDb, f.shopId, async (m) => { sent.push(m); return { status: 'sent', providerId: `synthetic-${m.id}` }; },
      { clock: () => daytime, testRecipient: phone });
    assert.equal(sent.length, 1, lastOn ? '변경 문자 한 통' : '등록 문자 한 통');
    assert.match(sent[0].body, lastOn ? /변경되었습니다/u : /예약되었습니다/u);
  }
});

