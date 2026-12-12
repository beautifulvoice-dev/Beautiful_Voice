const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { lockShopWrites } = require('../dist/common/shop-lock.js');
const { SmsTemplateService } = require('../dist/sms-templates/sms-template.service.js');
const { syncPreVisit } = require('../dist/sms/pre-visit-sync.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { SettingsService } = require('../dist/settings/settings.service.js');

const startsAt = '2026-12-01T06:00:00Z';

async function seedShop(client, { ownerPhone = '01000000000' } = {}) {
  const shopId = randomUUID();
  const customerId = randomUUID();
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic SMS shop')", [shopId]);
  await client.query('UPDATE crm.shop SET owner_contact_phone = $2 WHERE id = $1', [shopId, ownerPhone]);
  await client.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, 'Synthetic customer', 'web_manual')", [customerId, shopId]);
  return { shopId, customerId };
}

async function seedAppointment(client, { shopId, customerId }, start = startsAt) {
  const appointmentId = randomUUID();
  await client.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, 60, 'web_manual')`, [appointmentId, shopId, customerId, start]);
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

test('pre-visit sync moves an unclaimed reminder and restores it after opt-out ends', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  const upcoming = new Date();
  upcoming.setUTCDate(upcoming.getUTCDate() + 7);
  upcoming.setUTCHours(13, 0, 0, 0); // 22:00 KST → preceding 20:00 after the 24-hour lead.
  try {
    await client.query('BEGIN');
    const { shopId, customerId, appointmentId } = await seedAppointment(client, await seedShop(client), upcoming);
    await client.query("UPDATE crm.customer SET phone = '01000000001' WHERE shop_id = $1 AND id = $2", [shopId, customerId]);
    await client.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{pre_visit,body}', to_jsonb('Test reminder'::text)) WHERE id = $1", [shopId]);
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    await lockShopWrites(client, shopId);
    const queue = () => client.query(`
      SELECT id, status, cancel_reason, scheduled_at, quiet_hour_adjusted, quota_reserved_at, retry_count
      FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2 ORDER BY created_at, id`, [shopId, appointmentId]);
    const sms = new CustomerSmsSync();
    await syncPreVisit(client, shopId, appointmentId);
    const first = (await queue()).rows[0];
    assert.equal(first.status, 'scheduled');
    assert.equal(first.quiet_hour_adjusted, true);
    assert.equal(first.scheduled_at.getTime(), upcoming.getTime() - 26 * 3600_000);
    const moved = new Date(upcoming.getTime() + 86400_000);
    await client.query('UPDATE crm.appointment SET start_at = $3 WHERE shop_id = $1 AND id = $2', [shopId, appointmentId, moved]);
    await syncPreVisit(client, shopId, appointmentId);
    const rescheduled = (await queue()).rows;
    assert.equal(rescheduled.length, 1);
    assert.equal(rescheduled[0].id, first.id);
    assert.equal(rescheduled[0].scheduled_at.getTime(), first.scheduled_at.getTime() + 86400_000);
    await client.query('UPDATE crm.customer SET sms_opt_out = true WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
    await sms.cancelPendingSms(client, shopId, customerId, 'sms_opt_out');
    assert.equal((await queue()).rows[0].cancel_reason, 'sms_opt_out');
    await client.query('UPDATE crm.customer SET sms_opt_out = false WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
    await sms.resyncPreVisit(client, shopId, customerId);
    assert.equal((await queue()).rows[0].status, 'scheduled');

    // Model a provider rejection: the reminder is scheduled for retry with its claim
    // and quota reservation intact. Resync must leave an unchanged retry alone.
    await client.query('SET LOCAL ROLE bv_system');
    await client.query(`
      UPDATE crm.sms_messages SET claimed_at = $3, quota_reserved_at = $3, retry_count = 1
      WHERE shop_id = $1 AND id = $2`, [shopId, first.id, startsAt]);
    await client.query('SET LOCAL ROLE bv_app');
    await syncPreVisit(client, shopId, appointmentId);
    assert.equal((await queue()).rows.length, 1);
    assert.equal((await queue()).rows[0].retry_count, 1);

    const movedAgain = new Date(moved.getTime() + 86400_000);
    await client.query('UPDATE crm.appointment SET start_at = $3 WHERE shop_id = $1 AND id = $2', [shopId, appointmentId, movedAgain]);
    await syncPreVisit(client, shopId, appointmentId);
    await syncPreVisit(client, shopId, appointmentId);
    const [previous, replacement, ...duplicates] = (await queue()).rows;
    assert.equal(duplicates.length, 0);
    assert.equal(previous.id, first.id);
    assert.equal(previous.status, 'cancelled');
    assert.equal(previous.retry_count, 1);
    assert.equal(previous.quota_reserved_at.toISOString(), new Date(startsAt).toISOString());
    assert.notEqual(replacement.id, first.id);
    assert.equal(replacement.status, 'scheduled');
    assert.equal(replacement.retry_count, 0);
    assert.equal(replacement.quota_reserved_at, null);
    assert.equal(replacement.scheduled_at.getTime(), movedAgain.getTime() - 26 * 3600_000);
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});

test('customer phone changes cancel queued post-visit retries and preserve provider attempts', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const { shopId, customerId, appointmentId } = await seedAppointment(client, await seedShop(client));
    for (const status of ['queued', 'sending', 'sent', 'unknown']) {
      await client.query(`
        INSERT INTO crm.sms_messages
          (shop_id, customer_id, appointment_id, operation_key, kind, status, scheduled_at, recipient_phone,
           rendered_body, byte_length, message_type, claimed_at, quota_reserved_at, retry_count)
        VALUES ($1,$2,$3,$4,'post_visit_approved',$4,$5,'01000000001','Approved',8,'SMS',$5,$5,1)`,
      [shopId, customerId, appointmentId, status, startsAt]);
    }
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    await lockShopWrites(client, shopId);
    await new CustomerSmsSync().cancelPendingSms(client, shopId, customerId, 'phone_changed');
    const { rows } = await client.query(`
      SELECT operation_key, status, cancel_reason, claimed_at, quota_reserved_at, retry_count, rendered_body
      FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2`, [shopId, appointmentId]);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      const wasQueued = row.operation_key === 'queued';
      assert.equal(row.status, wasQueued ? 'cancelled' : row.operation_key);
      assert.equal(row.cancel_reason, wasQueued ? 'phone_changed' : null);
      assert.equal(row.claimed_at.toISOString(), new Date(startsAt).toISOString());
      assert.equal(row.quota_reserved_at.toISOString(), new Date(startsAt).toISOString());
      assert.equal(row.retry_count, 1);
      assert.equal(row.rendered_body, 'Approved');
    }
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});

test('editing the pre-visit template revives held reminders and re-plans only those whose send time passed', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  const upcoming = new Date();
  upcoming.setUTCDate(upcoming.getUTCDate() + 7);
  upcoming.setUTCHours(13, 0, 0, 0);
  try {
    await client.query('BEGIN');
    const shop = await seedShop(client);
    const future = await seedAppointment(client, shop, upcoming);
    const overdue = await seedAppointment(client, shop, new Date(upcoming.getTime() + 86400_000));
    const { rows: [template] } = await client.query(`
      UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{pre_visit,body}', to_jsonb('{매장 위치·링크} 예약 안내'::text))
       WHERE id = $1
      RETURNING (sms_templates->'pre_visit'->>'id')::uuid AS id, (sms_templates->'pre_visit'->>'version')::integer AS version`, [shop.shopId]);
    await client.query("UPDATE crm.customer SET phone = '01000000001' WHERE shop_id = $1 AND id = $2", [shop.shopId, shop.customerId]);
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shop.shopId]);
    await lockShopWrites(client, shop.shopId);
    await syncPreVisit(client, shop.shopId, future.appointmentId);
    await syncPreVisit(client, shop.shopId, overdue.appointmentId);
    const reminder = async ({ appointmentId }) => (await client.query(`
      SELECT id, status, scheduled_at, quiet_hour_adjusted, rendered_body, claimed_at, quota_reserved_at
      FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2`, [shop.shopId, appointmentId])).rows[0];
    const planned = await reminder(overdue);
    await client.query("UPDATE crm.sms_messages SET scheduled_at = clock_timestamp() - interval '1 minute' WHERE shop_id = $1 AND appointment_id = $2",
      [shop.shopId, overdue.appointmentId]);
    const blocked = await reminder(future);
    assert.equal(blocked.status, 'blocked_missing_vars');
    assert.equal(blocked.quiet_hour_adjusted, true);

    const templates = new SmsTemplateService();
    const unchanged = await templates.update(client, shop.shopId, template.id, { version: template.version, body: '{매장 위치·링크} 안내' });
    assert.deepEqual(await reminder(future), blocked);
    await templates.update(client, shop.shopId, template.id, { version: unchanged.version, body: '예약 안내' });

    assert.deepEqual(await reminder(future), { ...blocked, status: 'scheduled', rendered_body: '예약 안내\n문의 010-0000-0000' });
    // 보류된 사이 보낼 때가 지난 줄은 다시 잡는다(M7-R11). 이 예약은 제 시각이 아직 남아 그 시각으로 돌아간다.
    assert.deepEqual(await reminder(overdue), { ...planned, status: 'scheduled', rendered_body: '예약 안내\n문의 010-0000-0000' });
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});

test('M7-R14: without an owner contact phone the reminder is held, and filling the phone revives it even after its send time passed', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  const upcoming = new Date();
  upcoming.setUTCDate(upcoming.getUTCDate() + 7);
  upcoming.setUTCHours(13, 0, 0, 0);
  try {
    await client.query('BEGIN');
    const shop = await seedShop(client, { ownerPhone: null });
    const future = await seedAppointment(client, shop, upcoming);
    const overdue = await seedAppointment(client, shop, new Date(upcoming.getTime() + 86400_000));
    await client.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{pre_visit,body}', to_jsonb('예약 안내'::text)) WHERE id = $1", [shop.shopId]);
    await client.query("UPDATE crm.customer SET phone = '01000000001' WHERE shop_id = $1 AND id = $2", [shop.shopId, shop.customerId]);
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shop.shopId]);
    await lockShopWrites(client, shop.shopId);
    await syncPreVisit(client, shop.shopId, future.appointmentId);
    await syncPreVisit(client, shop.shopId, overdue.appointmentId);
    const sendAt = async ({ appointmentId }) => (await client.query(
      'SELECT scheduled_at FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2', [shop.shopId, appointmentId])).rows[0].scheduled_at;
    const planned = await sendAt(overdue);
    await client.query("UPDATE crm.sms_messages SET scheduled_at = clock_timestamp() - interval '1 minute' WHERE shop_id = $1 AND appointment_id = $2",
      [shop.shopId, overdue.appointmentId]);
    const reminder = async ({ appointmentId }) => (await client.query(
      'SELECT status, rendered_body FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2', [shop.shopId, appointmentId])).rows[0];
    assert.deepEqual(await reminder(future), { status: 'blocked_missing_vars', rendered_body: null });

    const settings = new SettingsService();
    const info = { refundPolicy: null, naverPlaceUrl: null, instagramUrl: null, landingUrl: null, locationText: null };
    await settings.saveShopInfo(client, shop.shopId, info);
    assert.equal((await reminder(future)).status, 'blocked_missing_vars', 'a save without the phone keeps it empty');
    await settings.saveShopInfo(client, shop.shopId, { ...info, ownerContactPhone: '02-0000-0000' });
    assert.deepEqual(await reminder(future), { status: 'scheduled', rendered_body: '예약 안내\n문의 02-0000-0000' });
    // 처음부터 보류로 만들어져 보낼 때가 지난 줄도 되살아난다 — 제 시각이 아직 남아 그 시각으로 다시 잡힌다(M7-R11).
    assert.deepEqual(await reminder(overdue), { status: 'scheduled', rendered_body: '예약 안내\n문의 02-0000-0000' });
    assert.deepEqual(await sendAt(overdue), planned);
  } finally {
    await client.query('ROLLBACK').finally(() => client.end());
  }
});
