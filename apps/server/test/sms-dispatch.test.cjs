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
    for (const table of ['action_logs', 'sms_messages', 'appointment_m1', 'customer', 'shop_settings']) {
      await pool.query('DELETE FROM crm.' + table + ' WHERE shop_id = $1', [shopId]);
    }
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic dispatch')", [shopId]);
  await pool.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1,$2,'Fixture',$3,'manual')",
    [customerId, shopId, phone]);
  await pool.query('INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, start_at, duration_min) VALUES ($1,$2,$3,$4,60)',
    [appointmentId, shopId, customerId, start]);
  return {
    shopId,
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
  'SELECT status, scheduled_at, retry_count, provider_message_id, quota_reserved_at FROM crm.sms_messages WHERE id = $1',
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
