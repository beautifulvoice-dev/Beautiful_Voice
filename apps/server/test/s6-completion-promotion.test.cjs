const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { promoteCompletionCards } = require('../dist/completion/promotion.js');

// 합성 데이터만 사용한다. 기준 시각은 매장 현지(Asia/Seoul) 14:00.
const NOW = new Date('2026-11-30T05:00:00.000Z');

async function withRollback(run) {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await run(client);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

async function asWorker(client, shopId, now = NOW) {
  await client.query('SET LOCAL ROLE bv_system');
  await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
  const summary = await promoteCompletionCards(client, shopId, now);
  await client.query('RESET ROLE');
  return summary;
}

async function seedShop(client) {
  const shopId = randomUUID();
  const customerId = randomUUID();
  const menuId = randomUUID();
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic promotion shop')", [shopId]);
  await client.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, 'Synthetic', 'manual')", [customerId, shopId]);
  await client.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menuId, shopId]);
  return { shopId, customerId, menuId };
}

async function appointment(client, { shopId, customerId, menuId }, startAt, durationMin = 60) {
  const { rows: [row] } = await client.query(`
    INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, version`, [randomUUID(), shopId, customerId, menuId, startAt, durationMin]);
  return row;
}

const cardsOf = (client, shopId) => client.query(`
  SELECT id, appointment_id, status, version, appointment_version, initial_deduction,
    appointment_start_at, appointment_duration_min, appointment_menu_id
  FROM crm.action_cards WHERE shop_id = $1 AND kind = 'completion_cycle' ORDER BY created_at, id`, [shopId]).then((r) => r.rows);

test('S6 승격: 종료 5분 전 경계에서 한 번만 만들고 선불 차감안과 예약 스냅샷을 저장한다', () => withRollback(async (client) => {
  const shop = await seedShop(client);
  await client.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, unit_type, label, signed_delta)
    VALUES ($1, $2, 'amount', 'payment', 50000)`, [shop.shopId, shop.customerId]);
  // 13:05 시작 60분 → 승격 경계 13:60-5 = 14:00
  const booked = await appointment(client, shop, '2026-11-30T04:05:00.000Z');

  assert.deepEqual(await asWorker(client, shop.shopId, new Date(NOW.getTime() - 1)), { created: 0, reopened: 0, skipped: 0 });
  assert.deepEqual(await asWorker(client, shop.shopId), { created: 1, reopened: 0, skipped: 0 });
  assert.deepEqual(await asWorker(client, shop.shopId), { created: 0, reopened: 0, skipped: 1 });

  const [card] = await cardsOf(client, shop.shopId);
  assert.equal(card.appointment_id, booked.id);
  assert.equal(card.status, 'pending');
  assert.deepEqual(card.initial_deduction, { instrument: 'prepaid', quantity: 30000 });
  assert.equal(card.appointment_start_at.toISOString(), '2026-11-30T04:05:00.000Z');
  assert.equal(card.appointment_duration_min, 60);
  assert.equal(card.appointment_menu_id, shop.menuId);
}));

test('S6 승격: 메뉴가 맞는 횟수권을 먼저 고르고, 잔액·권이 없으면 생략으로 저장한다', () => withRollback(async (client) => {
  const shop = await seedShop(client);
  const passId = randomUUID();
  await client.query(`INSERT INTO crm.customer_pass (id, shop_id, customer_id, name, menu_id) VALUES ($1, $2, $3, 'Synthetic pass', $4)`,
    [passId, shop.shopId, shop.customerId, shop.menuId]);
  await client.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, unit_type, pass_id, label, signed_delta)
    VALUES ($1, $2, 'sessions', $3, 'payment', 5)`, [shop.shopId, shop.customerId, passId]);
  await appointment(client, shop, '2026-11-30T04:00:00.000Z');

  const other = await seedShop(client);
  await appointment(client, other, '2026-11-30T04:00:00.000Z');

  assert.equal((await asWorker(client, shop.shopId)).created, 1);
  assert.equal((await asWorker(client, other.shopId)).created, 1);
  assert.deepEqual((await cardsOf(client, shop.shopId))[0].initial_deduction, { instrument: 'pass', quantity: 1, passId });
  assert.deepEqual((await cardsOf(client, other.shopId))[0].initial_deduction, { instrument: 'skipped', quantity: 0 });
}));

test('S6 승격: 전날 끝난 예약·다른 매장·고객 없는 예약·원장 보류 이력은 만들지 않는다', () => withRollback(async (client) => {
  const shop = await seedShop(client);
  const other = await seedShop(client);
  await appointment(client, shop, '2026-11-29T05:00:00.000Z');
  await appointment(client, other, '2026-11-30T04:00:00.000Z');
  await client.query(`INSERT INTO crm.appointment_m1 (shop_id, start_at, duration_min) VALUES ($1, '2026-11-30T04:00:00Z', 60)`, [shop.shopId]);
  const held = await appointment(client, shop, '2026-11-30T03:00:00.000Z');
  await client.query(`INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, available_at,
      initial_deduction, status, resolved_at, dismiss_reason)
    VALUES ($1, $2, $3, $4, now(), '{"instrument":"skipped","quantity":0}', 'dismissed', now(), 'user')`,
  [shop.shopId, shop.customerId, held.id, held.version]);

  assert.deepEqual(await asWorker(client, shop.shopId), { created: 0, reopened: 0, skipped: 2 });
  assert.equal((await cardsOf(client, other.shopId)).length, 0);
}));

test('S6 승격: 예약 변경으로 해제된 같은 회차 카드는 ID를 유지해 다시 열고 버전을 올린다', () => withRollback(async (client) => {
  const shop = await seedShop(client);
  const booked = await appointment(client, shop, '2026-11-30T03:00:00.000Z');
  assert.equal((await asWorker(client, shop.shopId)).created, 1);
  const [first] = await cardsOf(client, shop.shopId);
  await client.query(`UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'rescheduled', resolved_at = now()
    WHERE id = $1`, [first.id]);
  const { rows: [moved] } = await client.query(`UPDATE crm.appointment_m1 SET start_at = '2026-11-30T04:00:00Z'
    WHERE id = $1 RETURNING version`, [booked.id]);

  assert.deepEqual(await asWorker(client, shop.shopId), { created: 0, reopened: 1, skipped: 0 });
  const [card] = await cardsOf(client, shop.shopId);
  assert.equal(card.id, first.id);
  assert.equal(card.status, 'pending');
  assert.ok(card.version > first.version);
  assert.equal(card.appointment_version, moved.version);
  assert.equal(card.appointment_start_at.toISOString(), '2026-11-30T04:00:00.000Z');
}));
