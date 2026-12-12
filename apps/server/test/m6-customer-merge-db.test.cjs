// 번호 합치기의 DB 함수(crm.merge_customers, 정본 M6-R10·ST-M6-19). 실제 PostgreSQL, 앱 역할(bv_app)로 부른다.
// 수용 기준: 예약·기록·지갑 거래(지운 거래 포함)·횟수권·문자·카드를 한 번에 남는 고객으로 옮긴다 /
// 남는 고객이 숨김이면 되살리고 옮겨 간 쪽은 숨긴다 / 남는 고객에 대표 횟수권이 있으면 옮겨 온 대표 표시를 끈다 /
// 두 고객 version이 다르면 아무것도 옮기지 않는다 / 다른 매장·같은 고객은 거부 / 앱 역할은 예약 말고는 고객 ID를 직접 못 바꾼다.
// 합성 데이터만 쓴다(절대 규칙 8).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const [shopA, shopB] = [randomUUID(), randomUUID()];
const TABLES = ['sms_messages', 'action_cards', 'wallet_entry', 'customer_pass', 'customer_notes', 'appointment', 'customer'];

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
});

after(async () => {
  try {
    for (const table of TABLES) await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    await admin.query('DELETE FROM crm.event_log WHERE shop_id IN ($1, $2)', [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    await database.onModuleDestroy();
  }
});

let seq = 0;
async function customer(shopId, { phone = null, active = true } = {}) {
  seq += 1;
  const { rows: [row] } = await admin.query(
    `INSERT INTO crm.customer (shop_id, name, phone, active, deactivated_at, created_source)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN NULL ELSE now() END, 'web_manual') RETURNING id, version`,
    [shopId, `합성 고객 ${seq}`, phone, active]);
  return row;
}
const pass = async (shopId, customerId, primary) => (await admin.query(
  'INSERT INTO crm.customer_pass (shop_id, customer_id, name, is_primary) VALUES ($1, $2, $3, $4) RETURNING id',
  [shopId, customerId, `합성 횟수권 ${++seq}`, primary])).rows[0].id;

/** 옮겨 갈 고객에게 표 6개에 한 줄 이상씩 — 문자는 카드에, 차감은 횟수권에 이어져 있다(복합 FK). */
async function history(shopId, customerId) {
  const { rows: [appointment] } = await admin.query(
    `INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, status, created_source)
     VALUES ($1, $2, date_trunc('hour', now()) - interval '1 day', 60, 'completed', 'web_manual') RETURNING id`, [shopId, customerId]);
  await admin.query("INSERT INTO crm.customer_notes (shop_id, customer_id, content, created_source) VALUES ($1, $2, '합성 기록', 'web_manual')", [shopId, customerId]);
  const passId = await pass(shopId, customerId, true);
  await admin.query(
    `INSERT INTO crm.wallet_entry (shop_id, customer_id, unit_type, pass_id, label, signed_delta, appointment_id, cycle_seq, deleted_at)
     VALUES ($1, $2, 'amount', NULL, 'payment', 100000, NULL, NULL, NULL),
            ($1, $2, 'sessions', $3, 'payment', 10, NULL, NULL, NULL),
            ($1, $2, 'sessions', $3, 'deduct', -1, $4, 1, NULL),
            ($1, $2, 'amount', NULL, 'payment', 5000, NULL, NULL, now())`, [shopId, customerId, passId, appointment.id]);
  const cardId = randomUUID();
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shopId, customerId, appointment.id, { instrument: 'prepaid', quantity: 50000 }]);
  await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, action_card_id, operation_key, rendered_body, scheduled_at)
    VALUES ($1, $2, $3, $4, $5, 'Synthetic SMS', now())`, [shopId, customerId, appointment.id, cardId, `merge-${randomUUID()}`]);
  // 예전 회차(되돌린 완료)의 승인 사후 문자 — 이미 취소된 행도 옮겨져야 한다(보호 트리거는 취소하는 순간만 본다).
  const oldCardId = randomUUID();
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, cycle_seq, available_at, initial_deduction,
      status, resolved_at)
    VALUES ($1, $2, $3, $4, 1, 2, now(), $5, 'resolved', now())`, [oldCardId, shopId, customerId, appointment.id, { instrument: 'prepaid', quantity: 50000 }]);
  await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, action_card_id, operation_key, rendered_body, scheduled_at,
      status, cancel_reason)
    VALUES ($1, $2, $3, $4, $5, 'Synthetic SMS', now(), 'cancelled', 'appointment_reverted')`,
  [shopId, customerId, appointment.id, oldCardId, `merge-${randomUUID()}`]);
  return { appointmentId: appointment.id, passId };
}

const counts = async (customerId) => Object.fromEntries(await Promise.all(TABLES.slice(0, 6).map(async (table) =>
  [table, Number((await admin.query(`SELECT count(*) FROM crm.${table} WHERE customer_id = $1`, [customerId])).rows[0].count)])));
const merge = (shopId, from, to, fromVersion = from.version, toVersion = to.version, shopSetting = shopId) =>
  database.withShop(shopSetting, async (tx) => (await tx.query(
    'SELECT crm.merge_customers($1, $2, $3, $4, $5) AS r', [shopId, from.id, to.id, fromVersion, toVersion])).rows[0].r);
const state = async (id) => (await admin.query('SELECT active, deactivated_at IS NOT NULL AS hidden, version FROM crm.customer WHERE id = $1', [id])).rows[0];

test('합치기는 표 6개를 한 번에 옮기고, 숨긴 남는 고객을 되살리고, 옮겨 간 쪽을 숨긴다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000007001', active: false });
  const { passId } = await history(shopA, from.id);
  const toPrimary = await pass(shopA, to.id, true);

  const result = await merge(shopA, from, to);

  assert.equal(result.result, 'merged');
  assert.deepEqual(result.moved, { appointments: 1, notes: 1, walletEntries: 4, passes: 1, smsMessages: 2, cards: 2 });
  assert.deepEqual(await counts(from.id), { sms_messages: 0, action_cards: 0, wallet_entry: 0, customer_pass: 0, customer_notes: 0, appointment: 0 });
  assert.deepEqual(await counts(to.id), { sms_messages: 2, action_cards: 2, wallet_entry: 4, customer_pass: 2, customer_notes: 1, appointment: 1 });
  // 지운 거래(톰스톤)도 옮겨 와 지운 채로 남는다 — 잔액은 지운 것 빼고 그대로.
  const { rows: [balance] } = await admin.query(
    "SELECT sum(signed_delta) FILTER (WHERE unit_type = 'amount' AND deleted_at IS NULL)::int AS amount, count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS deleted FROM crm.wallet_entry WHERE customer_id = $1", [to.id]);
  assert.deepEqual(balance, { amount: 100000, deleted: 1 });
  // 남는 고객에 대표가 있으니 옮겨 온 횟수권의 대표 표시는 꺼진다.
  const { rows: primaries } = await admin.query('SELECT id FROM crm.customer_pass WHERE customer_id = $1 AND is_primary', [to.id]);
  assert.deepEqual(primaries.map((p) => p.id), [toPrimary]);
  assert.notEqual(passId, toPrimary);

  const [after, gone] = [await state(to.id), await state(from.id)];
  assert.deepEqual([after.active, after.hidden], [true, false]);
  assert.equal(after.version, result.customerVersion);
  assert.ok(after.version > to.version);
  assert.deepEqual([gone.active, gone.hidden], [false, true]);
});

test('합치기를 부른 고르기 카드도 옮겨지고, 부딪힌 고객은 옮겨 간 쪽으로 바뀌어 적힌다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000007005' });
  const { appointmentId } = await history(shopA, from.id);
  const { rows: [source] } = await admin.query("SELECT id FROM crm.action_cards WHERE customer_id = $1 AND kind = 'completion_cycle'", [from.id]);
  const { rows: [choice] } = await admin.query(
    `INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at,
       source_action_card_id, follow_up_reason, conflicting_customer_id)
     VALUES ($1, $2, $3, 1, 1, 'choice', now(), $4, 'merge_customers', $5) RETURNING id`, [shopA, from.id, appointmentId, source.id, to.id]);
  const result = await merge(shopA, from, to);
  assert.equal(result.moved.cards, 3);
  const { rows: [card] } = await admin.query('SELECT customer_id, conflicting_customer_id FROM crm.action_cards WHERE id = $1', [choice.id]);
  assert.deepEqual(card, { customer_id: to.id, conflicting_customer_id: from.id });
});

test('닫힌 고르기 카드는 같은 회차의 새 고르기 카드를 막지 않고, 대기 중인 것은 회차당 1장이다', async () => {
  const from = await customer(shopA);
  const other = await customer(shopA, { phone: '01000007009' });
  const { appointmentId } = await history(shopA, from.id);
  const { rows: [source] } = await admin.query("SELECT id FROM crm.action_cards WHERE customer_id = $1 AND kind = 'completion_cycle'", [from.id]);
  const choice = (status) => admin.query(
    `INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at,
       source_action_card_id, follow_up_reason, conflicting_customer_id, status, resolved_at, failure_reason)
     VALUES ($1, $2, $3, 1, 1, 'choice', now(), $4, 'merge_customers', $5, $6,
       CASE WHEN $6 = 'pending' THEN NULL ELSE now() END, CASE WHEN $6 = 'failed' THEN 'target_changed' END)`,
    [shopA, from.id, appointmentId, source.id, other.id, status]);
  await choice('failed');
  await choice('pending');
  await assert.rejects(choice('pending'), { code: '23505' });
});

test('남는 고객에 대표 횟수권이 없으면 옮겨 온 대표가 그대로 대표다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000007002' });
  const { passId } = await history(shopA, from.id);
  assert.equal((await merge(shopA, from, to)).result, 'merged');
  const { rows: primaries } = await admin.query('SELECT id FROM crm.customer_pass WHERE customer_id = $1 AND is_primary', [to.id]);
  assert.deepEqual(primaries.map((p) => p.id), [passId]);
});

test('어느 쪽이든 version이 다르면 아무것도 옮기지 않는다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA, { phone: '01000007003' });
  await history(shopA, from.id);
  const current = { fromCustomerVersion: from.version, customerVersion: to.version };
  assert.deepEqual(await merge(shopA, from, to, from.version, to.version + 1), { result: 'version_conflict', currentVersions: current });
  assert.deepEqual(await merge(shopA, from, to, from.version + 1, to.version), { result: 'version_conflict', currentVersions: current });
  assert.equal((await merge(shopA, from, to, null, to.version)).result, 'version_conflict', 'version이 비어 있으면 통과시키지 않는다');
  assert.equal((await counts(from.id)).appointment, 1);
  assert.equal((await state(from.id)).active, true);
});

test('같은 고객·다른 매장 고객은 거부하고, 매장 설정과 다른 매장 id로 부르면 오류다', async () => {
  const mine = await customer(shopA);
  const theirs = await customer(shopB, { phone: '01000007004' });
  assert.deepEqual(await merge(shopA, mine, mine), { result: 'invalid' });
  assert.deepEqual(await merge(shopA, mine, theirs), { result: 'not_found' });
  assert.deepEqual(await merge(shopA, { id: randomUUID(), version: 1 }, mine), { result: 'not_found' });
  await assert.rejects(merge(shopB, mine, theirs, mine.version, theirs.version, shopA), { code: '42501' });
});

// 예약은 예약 수정, 문자는 사전 안내 다시 맞추기(upsert)가 고객 ID를 써서 원래 열려 있다. 나머지 네 표는 이 함수로만 옮긴다.
test('앱 역할은 기록·지갑·횟수권·카드의 고객 ID를 직접 바꾸지 못한다', async () => {
  const from = await customer(shopA);
  const to = await customer(shopA);
  await history(shopA, from.id);
  for (const table of TABLES.slice(1, 5)) {
    await assert.rejects(database.withShop(shopA, (tx) => tx.query(`UPDATE crm.${table} SET customer_id = $1 WHERE customer_id = $2`, [to.id, from.id])),
      { code: '42501' }, table);
  }
});
