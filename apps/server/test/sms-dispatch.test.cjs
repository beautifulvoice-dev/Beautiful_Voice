const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { planPreVisit } = require('../dist/sms/pre-visit-schedule.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');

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

async function fixture(t) {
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
    [appointmentId, shopId, customerId, start]);
  return {
    shopId,
    clearOwnerPhone: () => pool.query('UPDATE crm.shop_settings SET owner_contact_phone = NULL WHERE shop_id = $1', [shopId]),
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
        [shopId, customerId, appointmentId, status, now, start, recipient, claimed, reservations]);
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
  assert.equal((await planPreVisit(pool, {
    ...time, aiAppliedAt: createdAt, now: new Date('2026-11-30T11:06:00Z'),
  })).status, 'skipped_last_minute');
  assert.equal((await planPreVisit(pool, time)).scheduledAt.toISOString(), '2026-11-30T11:00:00.000Z');
  const past = new Date('2026-11-30T11:01:00Z');
  assert.equal((await planPreVisit(pool, { ...time, now: past, aiAppliedAt: past })).status, 'skipped_last_minute');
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
