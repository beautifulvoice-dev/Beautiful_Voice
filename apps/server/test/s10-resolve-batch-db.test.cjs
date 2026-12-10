require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { CompletionBatchService } = require('../dist/actions/completion-batch.service.js');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { DatabaseService } = require('../dist/database.service.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

// 합성 데이터만 사용한다. 테스트마다 매장을 새로 만들어 후보가 섞이지 않게 한다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [];

before(async () => {
  await admin.connect();
  await database.onModuleInit();
});

after(async () => {
  try {
    await database.onModuleDestroy();
    const tables = ['completion_batch_items', 'completion_batches', 'sms_messages', 'action_logs', 'action_cards', 'wallet_entry',
      'customer_pass', 'appointment_m1', 'customer', 'menu', 'sms_templates', 'shop_settings', 'idempotency_key'];
    for (const table of tables) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

async function newShop() {
  const shop = randomUUID();
  const menu = randomUUID();
  shops.push(shop);
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S10 batch shop')", [shop]);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [[shop]]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
  return { shop, menu };
}

let phoneSeq = 0;
async function card({ shop, menu }, name, {
  phone = `0100000${String(2000 + ++phoneSeq)}`, optOut = false, balance = 50000, startedAgo = '70 min',
  initial = { instrument: 'prepaid', quantity: 30000 },
} = {}) {
  const customerId = randomUUID();
  const appointmentId = randomUUID();
  const cardId = randomUUID();
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, phone, sms_opt_out, created_source)
    VALUES ($1, $2, $3, $4, $5, 'web_manual')`, [customerId, shop, name, phone, optOut]);
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - $5::interval, 60, 'web_manual')`, [appointmentId, shop, customerId, menu, startedAgo]);
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shop, customerId, appointmentId, initial]);
  if (balance) await database.withShop(shop, (tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'amount', label: 'payment', value: balance }));
  return { cardId, appointmentId, customerId, name };
}

function service(queuePostVisit = queueApprovedPostVisit) {
  return new CompletionBatchService(
    new CompletionResolveService(new AppointmentM1Service(), new CustomerService(), wallet, { cancelPreVisit, queuePostVisit }));
}

async function batch(shop, body = { mode: 'all_ready', dateScope: 'any' }, { key = randomUUID(), runner = service(), headers } = {}) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const result = await runner.resolveBatch(database, shop, {
    method: 'POST', url: '/api/actions/resolve-batch', headers: headers ?? { 'idempotency-key': key }, body,
  }, response);
  return { result, response };
}

async function cardState(cardId) {
  const { rows: [row] } = await admin.query(`SELECT c.status,
    (SELECT count(*)::integer FROM crm.wallet_entry w WHERE w.appointment_id = c.appointment_id AND w.label = 'deduct') AS debit,
    (SELECT count(*)::integer FROM crm.sms_messages s WHERE s.action_card_id = c.id) AS sms
    FROM crm.action_cards c WHERE c.id = $1`, [cardId]);
  return row;
}

test('처리 가능한 카드만 승인하고 제외 사유별로 세며, 같은 키는 같은 요약을 재생한다', async () => {
  const s = await newShop();
  const ready = await card(s, 'Synthetic ready');
  const optedOut = await card(s, 'Synthetic opted out', { optOut: true });
  const inProgress = await card(s, 'Synthetic in progress', { startedAgo: '30 min' });
  const negative = await card(s, 'Synthetic negative', { balance: 10000 });
  const invalidPhone = await card(s, 'Synthetic invalid phone', { phone: '0101234' });
  const switched = await card(s, 'Synthetic switched', { initial: { instrument: 'pass', quantity: 1, passId: randomUUID() } });
  const amount = await card(s, 'Synthetic amount', { initial: { instrument: 'prepaid', quantity: 20000 } });
  const moved = await card(s, 'Synthetic moved');
  await admin.query("UPDATE crm.appointment_m1 SET start_at = start_at - interval '1 hour' WHERE id = $1", [moved.appointmentId]);

  const key = randomUUID();
  const { result, response } = await batch(s.shop, undefined, { key });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(result.queued, [{ cardId: ready.cardId, customerName: ready.name }]);
  assert.deepEqual(result.completedWithoutSms, [{ cardId: optedOut.cardId, customerName: optedOut.name }]);
  assert.deepEqual(result.skippedCounts, {
    IN_PROGRESS: 1, NEGATIVE_BALANCE: 1, MISSING_INFO: 1, INSTRUMENT_CHANGED: 1, AMOUNT_CHANGED: 1, TARGET_CHANGED: 1,
  });
  assert.equal(result.excludedInstrumentChanged, 1);

  assert.deepEqual(await cardState(ready.cardId), { status: 'resolved', debit: 1, sms: 1 });
  assert.deepEqual(await cardState(optedOut.cardId), { status: 'resolved', debit: 1, sms: 0 });
  assert.deepEqual(await cardState(moved.cardId), { status: 'failed', debit: 0, sms: 0 });
  for (const skipped of [inProgress, negative, invalidPhone, switched, amount]) {
    assert.deepEqual(await cardState(skipped.cardId), { status: 'pending', debit: 0, sms: 0 });
  }
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::integer FROM crm.action_logs WHERE shop_id = $1 AND event_type = 'completion_batch_skip'", [s.shop]);
  assert.equal(count, 6);

  await admin.query('UPDATE crm.customer SET name = $2 WHERE id = $1', [ready.customerId, 'Synthetic renamed']);
  const replay = await batch(s.shop, undefined, { key });
  assert.deepEqual(replay.result, result);
  assert.equal(replay.response.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual(await cardState(ready.cardId), { status: 'resolved', debit: 1, sms: 1 });
  await assert.rejects(batch(s.shop, { mode: 'all_ready', dateScope: 'today' }, { key }), { status: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
});

test('문자를 받지 않거나 번호가 없는 고객은 양식이 없어도 승인한다', async () => {
  const s = await newShop();
  const optedOut = await card(s, 'Synthetic optional', { phone: null, optOut: true });
  const noPhone = await card(s, 'Synthetic no phone', { phone: null, startedAgo: '80 min' });
  await card(s, 'Synthetic required');
  await admin.query('DELETE FROM crm.sms_templates WHERE shop_id = $1', [s.shop]);
  const { result } = await batch(s.shop);
  assert.deepEqual(result.completedWithoutSms, [
    { cardId: noPhone.cardId, customerName: noPhone.name }, { cardId: optedOut.cardId, customerName: optedOut.name }]);
  assert.deepEqual(result.skippedCounts, { MISSING_INFO: 1 });
  assert.deepEqual(await cardState(optedOut.cardId), { status: 'resolved', debit: 1, sms: 0 });
  assert.deepEqual(await cardState(noPhone.cardId), { status: 'resolved', debit: 1, sms: 0 });
});

test('번호 없는 손님은 완료·차감하고 사후 문자 대신 연락처 채우기 카드를 남긴다(D-121), 틀린 번호는 건너뛴다', async () => {
  const s = await newShop();
  const noPhone = await card(s, 'Synthetic no phone', { phone: null, startedAgo: '80 min' });
  const invalidPhone = await card(s, 'Synthetic invalid phone', { phone: '0101234' });
  const { result } = await batch(s.shop);
  assert.deepEqual(result.queued, []);
  assert.deepEqual(result.completedWithoutSms, [{ cardId: noPhone.cardId, customerName: noPhone.name }]);
  assert.deepEqual(result.skippedCounts, { MISSING_INFO: 1 });

  assert.deepEqual(await cardState(noPhone.cardId), { status: 'resolved', debit: 1, sms: 0 });
  assert.deepEqual(await cardState(invalidPhone.cardId), { status: 'pending', debit: 0, sms: 0 });
  const { rows: follows } = await admin.query(`SELECT c.kind, a.status AS appointment
    FROM crm.action_cards c JOIN crm.appointment_m1 a ON a.id = $2 WHERE c.source_action_card_id = $1`,
  [noPhone.cardId, noPhone.appointmentId]);
  assert.deepEqual(follows, [{ kind: 'sms_follow_up', appointment: 'completed' }]);
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::integer FROM crm.action_logs WHERE shop_id = $1 AND event_type = 'completion_batch_skip'", [s.shop]);
  assert.equal(count, 1, '틀린 번호만 제외 기록');
});

test('승인 중 문자 보완이 필요해진 카드만 되돌리고 다음 카드는 승인한다', async () => {
  const s = await newShop();
  const skipped = await card(s, 'Synthetic late missing info', { startedAgo: '80 min' });
  const ready = await card(s, 'Synthetic next');
  let queueCalls = 0;
  const runner = service(async (...args) => ++queueCalls === 1
    ? { outcome: 'needs_input', reason: 'missing_template' } : queueApprovedPostVisit(...args));
  const { result } = await batch(s.shop, undefined, { runner });
  assert.deepEqual(result.skippedCounts, { MISSING_INFO: 1 });
  assert.deepEqual(result.queued, [{ cardId: ready.cardId, customerName: ready.name }]);
  assert.deepEqual(await cardState(skipped.cardId), { status: 'pending', debit: 0, sms: 0 });
  const { rows: [state] } = await admin.query(`SELECT a.status,
    (SELECT count(*)::integer FROM crm.action_cards WHERE source_action_card_id = $2) AS follow_ups
    FROM crm.appointment_m1 a WHERE a.id = $1`, [skipped.appointmentId, skipped.cardId]);
  assert.deepEqual(state, { status: 'scheduled', follow_ups: 0 });
});

test('중간에 장애가 나면 결과를 남기지 않고 멈추고, 같은 키로 이어서 처리하며 이미 승인한 카드는 다시 승인하지 않는다', async () => {
  const s = await newShop();
  const first = await card(s, 'Synthetic first', { startedAgo: '80 min' });
  const second = await card(s, 'Synthetic second', { startedAgo: '70 min' });
  const key = randomUUID();
  let calls = 0;
  const flaky = service(async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('synthetic outage');
    return queueApprovedPostVisit(...args);
  });
  await assert.rejects(batch(s.shop, undefined, { key, runner: flaky }), /synthetic outage/);
  assert.deepEqual(await cardState(first.cardId), { status: 'resolved', debit: 1, sms: 1 });
  assert.deepEqual(await cardState(second.cardId), { status: 'pending', debit: 0, sms: 0 });

  await assert.rejects(batch(s.shop, undefined, { key }), { status: 409, code: 'BATCH_IN_PROGRESS' });
  await admin.query("UPDATE crm.completion_batches SET lease_until = now() - interval '1 second' WHERE shop_id = $1", [s.shop]);
  const later = await card(s, 'Synthetic later');
  const { result } = await batch(s.shop, undefined, { key });
  assert.deepEqual(result.queued.map(({ cardId }) => cardId), [first.cardId, second.cardId], '후보는 처음 요청 때 고정');
  assert.deepEqual(await cardState(first.cardId), { status: 'resolved', debit: 1, sms: 1 });
  assert.deepEqual(await cardState(second.cardId), { status: 'resolved', debit: 1, sms: 1 });
  assert.deepEqual(await cardState(later.cardId), { status: 'pending', debit: 0, sms: 0 });
});

test('today는 매장 현지 오늘 예약만 고르고, 후보가 없어도 200 빈 요약이다', async () => {
  const s = await newShop();
  const old = await card(s, 'Synthetic old', { startedAgo: '3 days' });
  const { result, response } = await batch(s.shop, { mode: 'all_ready', dateScope: 'today' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual({ ...result, batchId: undefined },
    { batchId: undefined, queued: [], completedWithoutSms: [], skippedCounts: {}, excludedInstrumentChanged: 0 });
  assert.deepEqual(await cardState(old.cardId), { status: 'pending', debit: 0, sms: 0 });
});

test('다른 매장 카드는 후보에 들지 않고, 키 없음은 400, 날짜 조건 누락·모르는 값은 422', async () => {
  const s = await newShop();
  const other = await newShop();
  const foreign = await card(other, 'Synthetic foreign');
  const { result } = await batch(s.shop);
  assert.deepEqual(result.queued, []);
  assert.deepEqual(await cardState(foreign.cardId), { status: 'pending', debit: 0, sms: 0 });
  await assert.rejects(batch(s.shop, undefined, { headers: {} }), { status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
  await assert.rejects(batch(s.shop, { mode: 'all_ready' }), { status: 422, code: 'VALIDATION_FAILED' });
  await assert.rejects(batch(s.shop, { mode: 'all_ready', dateScope: 'not_today' }), { status: 422, code: 'VALIDATION_FAILED' });
});
