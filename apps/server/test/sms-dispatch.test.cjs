const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { planPreVisit } = require('../dist/sms/pre-visit-schedule.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');
const { syncPreVisit } = require('../dist/sms/pre-visit-sync.js');
const { SettingsService } = require('../dist/settings/settings.service.js');

const pool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
after(() => pool.end());
const phone = '01000001234';
const now = new Date('2026-11-30T05:00:00Z');
const start = '2026-12-01T05:00:00Z';

const db = {
  async withSystem(run) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE bv_system');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
};

// 웹·카드 수락 쓰기와 같은 권한(bv_app + 매장 범위)으로 돌린다.
async function asApp(shopId, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    await run(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function fixture(t, startAt = start) {
  const [shopId, customerId, appointmentId] = Array.from({ length: 3 }, () => randomUUID());
  t.after(async () => {
    for (const table of ['action_logs', 'sms_messages', 'action_cards', 'sms_templates', 'appointment_m1', 'customer', 'shop_settings']) {
      await pool.query('DELETE FROM crm.' + table + ' WHERE shop_id = $1', [shopId]);
    }
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic dispatch')", [shopId]);
  await pool.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = $1", [shopId]);
  await pool.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'pre_visit', 'Reminder')", [shopId]);
  await pool.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1,$2,'Fixture',$3,'web_manual')",
    [customerId, shopId, phone]);
  await pool.query("INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, start_at, duration_min, created_source) VALUES ($1,$2,$3,$4,60,'web_manual')",
    [appointmentId, shopId, customerId, startAt]);
  return {
    shopId,
    clearOwnerPhone: () => pool.query('UPDATE crm.shop_settings SET owner_contact_phone = NULL WHERE shop_id = $1', [shopId]),
    // 설정 화면 저장과 같은 길 — 번호를 채우면 보류된 사전 안내 되살리기까지 돈다.
    fillOwnerPhone: () => asApp(shopId, (client) => new SettingsService().saveShopInfo(client, shopId, {
      refundPolicy: null, naverPlaceUrl: null, instagramUrl: null, landingUrl: null, locationText: null, ownerContactPhone: '010-0000-0000',
    })),
    editTemplate: (body) => pool.query("UPDATE crm.sms_templates SET body = $2 WHERE shop_id = $1 AND template_key = 'pre_visit'", [shopId, body]),
    async seedApproved() {
      await pool.query("UPDATE crm.appointment_m1 SET status = 'completed' WHERE shop_id = $1 AND id = $2", [shopId, appointmentId]);
      const { rows: [card] } = await pool.query(`INSERT INTO crm.action_cards
        (shop_id, customer_id, appointment_id, appointment_version, available_at, resolved_at, status)
        SELECT shop_id, customer_id, id, version, $3, $3, 'resolved' FROM crm.appointment_m1 WHERE shop_id = $1 AND id = $2
        RETURNING id`, [shopId, appointmentId, now]);
      const { rows: [message] } = await pool.query(`INSERT INTO crm.sms_messages
        (shop_id, customer_id, appointment_id, action_card_id, operation_key, recipient_phone, rendered_body, byte_length, message_type, scheduled_at)
        VALUES ($1,$2,$3,$4,'approved-fixture',$5,'Approved',8,'SMS',$6) RETURNING id`,
      [shopId, customerId, appointmentId, card.id, phone, now]);
      return message.id;
    },
    async seed({ status = 'scheduled', reservations = 1, recipient = phone, claimed = null } = {}) {
      const { rows } = await pool.query(
        `INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, operation_key, kind, status,
          scheduled_at, appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, claimed_at, quota_reserved_at)
         SELECT $1,$2,$3,gen_random_uuid()::text,'pre_visit_auto',$4,$5,$6,$7,'Reminder',8,'SMS',$8,
           CASE WHEN $4 = 'sent' THEN $5::timestamptz ELSE $8::timestamptz END
         FROM generate_series(1,$9::integer) RETURNING id`,
        [shopId, customerId, appointmentId, status, now, startAt, recipient, claimed, reservations]);
      return rows[0].id;
    },
  };
}

const state = async (id) => (await pool.query(
  `SELECT status, scheduled_at, retry_count, provider_message_id, quota_reserved_at, rendered_body, message_type, lms_title
    FROM crm.sms_messages WHERE id = $1`,
  [id])).rows[0];

test('pre-visit scheduling applies AI undo after the quiet-hours adjustment', async () => {
  const createdAt = new Date('2026-11-30T10:55:00Z');
  const time = { startAt: new Date('2026-12-01T12:00:00Z'), now: createdAt, timezone: 'Asia/Seoul' };
  assert.deepEqual(await planPreVisit(pool, { ...time, aiAppliedAt: createdAt }), {
    status: 'scheduled', scheduledAt: new Date('2026-11-30T11:05:00Z'), quietHourAdjusted: true,
  });
  assert.deepEqual(await planPreVisit(pool, {
    ...time, aiAppliedAt: createdAt, now: new Date('2026-11-30T10:58:00Z'),
  }), {
    status: 'scheduled', scheduledAt: new Date('2026-11-30T11:05:00Z'), quietHourAdjusted: true,
  });
  // 늦춘 11:05(서울 20:05)도 지났으면 D-115로 예약 당일(12/1) 서울 08:00에 보낸다(예약은 서울 21:00).
  assert.deepEqual(await planPreVisit(pool, {
    ...time, aiAppliedAt: createdAt, now: new Date('2026-11-30T11:06:00Z'),
  }), { status: 'scheduled', scheduledAt: new Date('2026-11-30T23:00:00Z'), quietHourAdjusted: false });
  assert.equal((await planPreVisit(pool, time)).scheduledAt.toISOString(), '2026-11-30T11:00:00.000Z');
  const past = new Date('2026-11-30T11:01:00Z');
  assert.deepEqual(await planPreVisit(pool, { ...time, now: past, aiAppliedAt: past }),
    { status: 'scheduled', scheduledAt: new Date('2026-11-30T23:00:00Z'), quietHourAdjusted: false });
});

// 서울 = UTC+9. kst('2026-12-09T08:00') → 그 시각의 UTC Date.
const kst = (local) => new Date(local + ':00+09:00');
const plan = (startLocal, nowLocal, extra = {}) =>
  planPreVisit(pool, { startAt: kst(startLocal), now: kst(nowLocal), timezone: 'Asia/Seoul', ...extra });

test('pre-visit pulls a night send time back to the preceding 20:00 (AC-M7-4)', async () => {
  // 12/8 10:00 저장, 예약 12/10 07:00 → 보낼 때가 내일(12/9) 07:00 → 오늘(12/8) 20:00.
  assert.deepEqual(await plan('2026-12-10T07:00', '2026-12-08T10:00'), {
    status: 'scheduled', scheduledAt: kst('2026-12-08T20:00'), quietHourAdjusted: true,
  });
});

test('a pre-visit whose send time already passed goes out at 08:00 on the appointment day (D-115)', async () => {
  // AC-M7-20: 12/8 15:00·20:30에 12/9 11:00 예약 → 24시간 전(12/8 11:00)은 지났지만 12/9 08:00.
  for (const saved of ['2026-12-08T15:00', '2026-12-08T20:30']) {
    assert.deepEqual(await plan('2026-12-09T11:00', saved), {
      status: 'scheduled', scheduledAt: kst('2026-12-09T08:00'), quietHourAdjusted: false,
    }, saved);
  }
  // AC-M7-21: 밤 12/8 22:30에 잡아도 12/9 08:00.
  assert.deepEqual(await plan('2026-12-09T11:00', '2026-12-08T22:30'), {
    status: 'scheduled', scheduledAt: kst('2026-12-09T08:00'), quietHourAdjusted: false,
  });
  // 밤으로 당긴 20:00이 지난 경우도 같다(2시간 전 매장, 09:00 예약을 06:00에 저장).
  assert.deepEqual(await plan('2026-12-09T09:00', '2026-12-09T06:00', { leadHours: 2 }), {
    status: 'scheduled', scheduledAt: kst('2026-12-09T08:00'), quietHourAdjusted: false,
  });
});

test('the same-day 08:00 fallback skips when 08:00 passed or is later than 30 minutes before start (AC-M7-22)', async () => {
  assert.equal((await plan('2026-12-09T11:00', '2026-12-09T08:10')).status, 'skipped_last_minute');
  assert.equal((await plan('2026-12-09T08:20', '2026-12-08T20:30')).status, 'skipped_last_minute');
  // 경계: 시작 08:30이면 08:00이 딱 30분 전이라 보낸다, 08:29면 건너뛴다.
  assert.deepEqual(await plan('2026-12-09T08:30', '2026-12-08T20:30'), {
    status: 'scheduled', scheduledAt: kst('2026-12-09T08:00'), quietHourAdjusted: false,
  });
  assert.equal((await plan('2026-12-09T08:29', '2026-12-08T20:30')).status, 'skipped_last_minute');
  // 지금이 정확히 08:00이면 이미 지난 것으로 본다(now < 당일 08:00).
  assert.equal((await plan('2026-12-09T11:00', '2026-12-09T08:00')).status, 'skipped_last_minute');
});

test('an AI-applied booking delays the same-day 08:00 pre-visit by 10 minutes and rechecks the 30-minute rule', async () => {
  const appliedAt = kst('2026-12-09T07:55');
  assert.deepEqual(await plan('2026-12-09T10:00', '2026-12-09T07:55', { aiAppliedAt: appliedAt }), {
    status: 'scheduled', scheduledAt: kst('2026-12-09T08:05'), quietHourAdjusted: false,
  });
  // 08:05는 08:30 예약의 30분 전(08:00)보다 늦다 → 건너뜀.
  assert.equal((await plan('2026-12-09T08:30', '2026-12-09T07:55', { aiAppliedAt: appliedAt })).status,
    'skipped_last_minute');
});

test('a Naver booking with a mobile number gets the same pre-visit schedule (S6-R4)', async (t) => {
  const [shopId, customerId, appointmentId] = Array.from({ length: 3 }, () => randomUUID());
  t.after(async () => {
    for (const table of ['sms_messages', 'sms_templates', 'appointment_m1', 'customer', 'shop_settings']) {
      await pool.query('DELETE FROM crm.' + table + ' WHERE shop_id = $1', [shopId]);
    }
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  // 실제 시계로 도는 함수라 사흘 뒤 서울 14:00 예약을 쓴다 → 24시간 전 14:00, 밤이 아니다.
  const day = new Date(Date.now() + 3 * 86400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const startAt = kst(day + 'T14:00');
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic naver')", [shopId]);
  // 원장 연락 번호가 비면 문자를 만들지 않는다(M7-R14).
  await pool.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = $1", [shopId]);
  await pool.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'pre_visit', 'Reminder')", [shopId]);
  await pool.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1,$2,'Fixture',$3,'naver')",
    [customerId, shopId, phone]);
  await pool.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1,$2,$3,$4,60,'naver')`, [appointmentId, shopId, customerId, startAt]);
  await asApp(shopId, (client) => syncPreVisit(client, shopId, appointmentId));
  const { rows } = await pool.query(`SELECT status, scheduled_at FROM crm.sms_messages
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto'`, [shopId, appointmentId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'scheduled');
  assert.equal(rows[0].scheduled_at.getTime(), startAt.getTime() - 24 * 3600_000);
});

test('two PostgreSQL workers claim the same reminder only once', async (t) => {
  const shop = await fixture(t);
  const other = await fixture(t);
  const id = await shop.seed();
  const outside = await other.seed();
  const calls = [];
  const deliver = async (message) => {
    calls.push(message.id);
    await delay(30);
    return { status: 'sent', providerId: 'synthetic-sent' };
  };
  await Promise.all(Array.from({ length: 2 }, () => dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => now })));
  assert.deepEqual(calls, [id]);
  assert.equal((await state(id)).provider_message_id, 'synthetic-sent');
  assert.equal((await state(outside)).status, 'scheduled');
});

test('known rejection can retry, a stale or ambiguous attempt cannot, and halt pauses the shop', async (t) => {
  const shop = await fixture(t);
  const id = await shop.seed();
  const stale = await shop.seed({ status: 'sending', claimed: new Date(now.getTime() - 6 * 60_000) });
  await dispatchSmsForShop(db, shop.shopId, async () => ({ status: 'not_accepted' }), { clock: () => now });
  const retry = await state(id);
  assert.equal(retry.status, 'scheduled');
  assert.equal(retry.retry_count, 1);
  assert.equal(retry.scheduled_at.toISOString(), '2026-11-30T05:01:00.000Z');
  assert.equal((await state(stale)).status, 'unknown');
  assert.equal(await dispatchSmsForShop(db, shop.shopId, async () => ({ status: 'halt' }), { clock: () => retry.scheduled_at }), 'halt');
  assert.equal((await state(id)).status, 'scheduled');
  let attempts = 0;
  const recordUnexpectedSend = async () => { attempts++; return { status: 'unknown' }; };
  await dispatchSmsForShop(db, shop.shopId, recordUnexpectedSend, { clock: () => retry.scheduled_at });
  assert.equal(attempts, 0);
  await pool.query('UPDATE crm.shop_settings SET sms_paused_at = NULL WHERE shop_id = $1', [shop.shopId]);
  await dispatchSmsForShop(db, shop.shopId, async () => { throw new Error('synthetic network failure'); }, { clock: () => retry.scheduled_at });
  assert.equal((await state(id)).status, 'unknown');
  await dispatchSmsForShop(db, shop.shopId, recordUnexpectedSend, { clock: () => retry.scheduled_at });
  assert.equal(attempts, 0);
});

test('either the recipient or the shop daily limit defers an unsent reminder', async (t) => {
  for (const [reservations, recipient] of [[4, phone], [100, '01000001235']]) {
    const shop = await fixture(t);
    await shop.seed({ status: 'sent', reservations, recipient });
    const id = await shop.seed();
    let calls = 0;
    await dispatchSmsForShop(db, shop.shopId, async () => { calls++; return { status: 'failed' }; }, { clock: () => now });
    assert.equal(calls, 0);
    const deferred = await state(id);
    assert.equal(deferred.status, 'scheduled');
    assert.equal(deferred.scheduled_at.toISOString(), '2026-11-30T23:00:00.000Z');
    assert.equal(deferred.quota_reserved_at, null);
  }
});

test('first claim uses the saved template and freezes it across retries', async (t) => {
  const shop = await fixture(t);
  const outside = await fixture(t);
  const id = await shop.seed();
  const outsideId = await outside.seed();
  const template = 'A'.repeat(91) + ' {고객 이름} {지갑 잔액}';
  await shop.editTemplate(template);
  await db.withSystem(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shop.shopId]);
    assert.equal((await client.query('SELECT * FROM crm.pre_visit_sms_render_inputs($1)', [outsideId])).rowCount, 0);
    assert.equal((await client.query("SELECT * FROM crm.claim_rendered_pre_visit_sms($1, 1, $2, 'No', 2, 'SMS', NULL)",
      [outsideId, now])).rowCount, 0);
  });
  const attempts = [];
  await dispatchSmsForShop(db, shop.shopId, async (message) => {
    attempts.push(message);
    return { status: 'not_accepted' };
  }, { clock: () => now });
  const snapshot = await state(id);
  const body = 'A'.repeat(91) + ' Fixture 0원\n문의 010-0000-0000';
  assert.equal(snapshot.rendered_body, body);
  assert.equal(snapshot.message_type, 'LMS');
  assert.equal(snapshot.lms_title, 'Synthetic dispatch');
  assert.equal((await state(outsideId)).rendered_body, 'Reminder');

  await shop.editTemplate('New reminder');
  await dispatchSmsForShop(db, shop.shopId, async (message) => {
    attempts.push(message);
    return { status: 'sent', providerId: 'synthetic-sent' };
  }, { clock: () => snapshot.scheduled_at });
  assert.deepEqual(attempts.map(({ body, type, title }) => [body, type, title]),
    Array.from({ length: 2 }, () => [body, 'LMS', 'Synthetic dispatch']));
});

test('M8-R9: an approved post-visit SMS due at night waits as queued until 08:00 in the shop timezone', async (t) => {
  const shop = await fixture(t);
  const id = await shop.seedApproved();
  const sent = [];
  const deliver = async (message) => {
    sent.push(message.body);
    return { status: 'sent', providerId: 'synthetic-night' };
  };
  // 21:30 KST에 차례가 오면 다음 날 08:00, 07:30 KST에 차례가 오면 그날 08:00으로 미룬다.
  for (const [clock, morning] of [['2026-11-30T12:30:00Z', '2026-11-30T23:00:00.000Z'], ['2026-11-30T22:30:00Z', '2026-11-30T23:00:00.000Z']]) {
    await pool.query('UPDATE crm.sms_messages SET scheduled_at = $2 WHERE id = $1', [id, clock]);
    await dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => new Date(clock) });
    const held = await state(id);
    assert.equal(held.status, 'queued');
    assert.equal(held.scheduled_at.toISOString(), morning);
    assert.equal(held.quota_reserved_at, null);
  }
  assert.deepEqual(sent, []);
  const { rows: logs } = await pool.query(
    "SELECT result_code FROM crm.action_logs WHERE shop_id = $1 AND event_type = 'post_visit_dispatch'", [shop.shopId]);
  assert.deepEqual(logs.map((row) => row.result_code), ['quiet_hours', 'quiet_hours']);

  await dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => new Date('2026-11-30T23:00:00Z') });
  assert.deepEqual(sent, ['Approved']);
  assert.equal((await state(id)).status, 'sent');
});

test('missing substitutions block the reminder and do not rewrite approved post-visit SMS', async (t) => {
  const shop = await fixture(t);
  await shop.editTemplate('{횟수권 이름}');
  const id = await shop.seed();
  const send = [];
  const deliver = async (message) => {
    send.push(message.body);
    return { status: 'sent', providerId: 'synthetic-sent' };
  };
  await dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => now });
  assert.deepEqual(send, []);
  const blocked = await state(id);
  assert.equal(blocked.status, 'blocked_missing_vars');
  assert.equal(blocked.quota_reserved_at, null);

  const post = await shop.seedApproved();
  await db.withSystem(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shop.shopId]);
    assert.equal((await client.query("SELECT * FROM crm.claim_rendered_pre_visit_sms($1, 1, $2, 'No', 2, 'SMS', NULL)",
      [post, now])).rowCount, 0);
  });
  await dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => now });
  assert.deepEqual(send, ['Approved']);
  assert.equal((await state(post)).rendered_body, 'Approved');
});

test('D-123: a reminder whose template uses {메뉴} goes out as the default text when the menu is empty', async (t) => {
  const shop = await fixture(t);
  await shop.editTemplate('{고객 이름}님, {메뉴} 안내');
  const id = await shop.seed();
  const send = [];
  await dispatchSmsForShop(db, shop.shopId, async (message) => {
    send.push(message.body);
    return { status: 'sent', providerId: 'synthetic-sent' };
  }, { clock: () => now });
  const body = '[Synthetic dispatch] Fixture님, 12월 1일(화) 오후 2시 약속이세요. 감사합니다.\n문의 010-0000-0000';
  assert.deepEqual(send, [body]);
  assert.deepEqual([(await state(id)).status, (await state(id)).rendered_body], ['sent', body]);
});

test('S5-R9: a cleared owner contact phone holds the reminder and cancels claimed or approved SMS before sending', async (t) => {
  const shop = await fixture(t);
  const approved = await fixture(t);
  const id = await shop.seed();
  const retry = await shop.seed({ claimed: now });
  const post = await approved.seedApproved();
  await shop.clearOwnerPhone();
  await approved.clearOwnerPhone();
  const send = [];
  const deliver = async (message) => {
    send.push(message.body);
    return { status: 'sent', providerId: 'synthetic-sent' };
  };
  await dispatchSmsForShop(db, shop.shopId, deliver, { clock: () => now });
  await dispatchSmsForShop(db, approved.shopId, deliver, { clock: () => now });
  assert.deepEqual(send, []);
  const held = await state(id);
  assert.deepEqual([held.status, held.quota_reserved_at], ['blocked_missing_vars', null]);
  assert.equal((await state(retry)).status, 'cancelled');
  assert.equal((await state(post)).status, 'cancelled');
  const { rows } = await pool.query(`SELECT shop_id, count(*)::int AS n FROM crm.action_logs
    WHERE shop_id = ANY($1::uuid[]) AND result_code = 'owner_phone_missing' GROUP BY shop_id`, [[shop.shopId, approved.shopId]]);
  assert.deepEqual(Object.fromEntries(rows.map(({ shop_id, n }) => [shop_id, n])), { [shop.shopId]: 2, [approved.shopId]: 1 });
});

test('M7-R14: a reminder held at dispatch is re-planned once the owner phone is filled after its send time (M7-R11)', async (t) => {
  // 되살리기는 실제 시계로 돈다. 사흘 뒤 서울 15:00 예약에 168시간 전 안내 → 보낼 때는 이미 지났고 당일 08:00이 남는다.
  const day = new Date(Date.now() + 3 * 86400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const later = await fixture(t, kst(day + 'T15:00'));
  await pool.query('UPDATE crm.shop_settings SET pre_visit_hours = 168 WHERE shop_id = $1', [later.shopId]);
  // 20분 뒤 예약은 당일 08:00이 시작 30분 전보다 늦어(또는 이미 지나) 건너뛴다.
  const soon = await fixture(t, new Date(Date.now() + 20 * 60_000));
  const ids = [await later.seed(), await soon.seed()];
  for (const shop of [later, soon]) {
    await shop.clearOwnerPhone();
    await dispatchSmsForShop(db, shop.shopId, async () => ({ status: 'sent', providerId: 'must-not-send' }), { clock: () => new Date() });
  }
  const held = await Promise.all(ids.map(state));
  assert.deepEqual(held.map(({ status, scheduled_at }) => [status, scheduled_at]),
    [['blocked_missing_vars', now], ['blocked_missing_vars', now]]);

  for (const shop of [later, soon]) await shop.fillOwnerPhone();
  const [revived, skipped] = await Promise.all(ids.map(state));
  assert.deepEqual([revived.status, revived.scheduled_at, revived.rendered_body],
    ['scheduled', kst(day + 'T08:00'), 'Reminder\n문의 010-0000-0000']);
  assert.equal(skipped.status, 'skipped_last_minute');
});
