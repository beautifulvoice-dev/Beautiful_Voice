const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { lockShopWrites } = require('../dist/common/shop-lock.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');

const startsAt = '2026-12-01T06:00:00Z';

async function seedShop(client) {
  const shopId = randomUUID();
  const customerId = randomUUID();
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic SMS shop')", [shopId]);
  await client.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, 'Synthetic customer', 'manual')", [customerId, shopId]);
  return { shopId, customerId };
}

async function seedAppointment(client, { shopId, customerId }, start = startsAt) {
  const appointmentId = randomUUID();
  await client.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, start_at, duration_min)
    VALUES ($1, $2, $3, $4, 60)`, [appointmentId, shopId, customerId, start]);
  return { shopId, customerId, appointmentId };
}

test('cancelPreVisit cancels only the unclaimed reminder for the given shop and booking', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const shop = await seedShop(client);
    const target = await seedAppointment(client, shop);
    const other = await seedAppointment(client, shop, '2026-12-01T08:00:00Z');
    const outside = await seedAppointment(client, await seedShop(client));
    const fixtures = [
      ['eligible', target, 'pre_visit_auto', 'scheduled', null, null],
      ['claimed', target, 'pre_visit_auto', 'scheduled', startsAt, null],
      ['quota-reserved', target, 'pre_visit_auto', 'scheduled', null, startsAt],
      ['sending', target, 'pre_visit_auto', 'sending', startsAt, startsAt],
      ['sent', target, 'pre_visit_auto', 'sent', startsAt, startsAt],
      ['post-visit', target, 'post_visit_approved', 'queued', null, null],
      ['other-appointment', other, 'pre_visit_auto', 'scheduled', null, null],
      ['other-shop', outside, 'pre_visit_auto', 'scheduled', null, null],
    ];
    for (const [key, booking, kind, status, claimedAt, quotaReservedAt] of fixtures) {
      await client.query(`INSERT INTO crm.sms_messages
        (shop_id, customer_id, appointment_id, operation_key, kind, status, scheduled_at,
         appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, claimed_at, quota_reserved_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $7, '01000001234', 'Synthetic SMS', 13, 'SMS', $8, $9)`,
      [booking.shopId, booking.customerId, booking.appointmentId, key, kind, status, startsAt, claimedAt, quotaReservedAt]);
    }

    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shop.shopId]);
    await lockShopWrites(client, shop.shopId);
    await cancelPreVisit(client, shop.shopId, target.appointmentId);
    await cancelPreVisit(client, shop.shopId, target.appointmentId);
    await client.query('RESET ROLE');

    const { rows } = await client.query(`SELECT operation_key, status, cancel_reason, version
      FROM crm.sms_messages WHERE shop_id IN ($1, $2)`, [shop.shopId, outside.shopId]);
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.operation_key, [row.status, row.cancel_reason, row.version]])),
      Object.fromEntries(fixtures.map(([key, , , status]) =>
        [key, key === 'eligible' ? ['cancelled', 'appointment_completed', 2] : [status, null, 1]])));
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});
