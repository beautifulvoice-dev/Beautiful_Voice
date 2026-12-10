require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { DatabaseService } = require('../dist/database.service.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');
const { listCompletionActions } = require('../dist/actions/completion-read.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const menu = randomUUID();
const service = (queuePostVisit = queueApprovedPostVisit) =>
  new CompletionResolveService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()), wallet, { cancelPreVisit, queuePostVisit });

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S6-12 shop'), ($2, 'S6-12 other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
  await admin.query("INSERT INTO crm.shop_settings (shop_id) VALUES ($1) ON CONFLICT DO NOTHING", [shop]);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    const tables = ['sms_messages', 'action_logs', 'action_cards', 'wallet_entry', 'customer_pass', 'appointment_m1',
      'customer', 'menu', 'sms_templates', 'shop_settings', 'idempotency_key'];
    for (const table of tables) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

async function customer(phone = null, customerShop = shop) {
  const id = randomUUID();
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, 'Synthetic', $3, 'web_manual')",
    [id, customerShop, phone]);
  return id;
}

async function fixture(phone = null, quantity = 30000) {
  const customerId = await customer(phone);
  const appointmentId = randomUUID();
  const cardId = randomUUID();
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - interval '56 min', 60, 'web_manual')`, [appointmentId, shop, customerId, menu]);
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shop, customerId, appointmentId, { instrument: 'prepaid', quantity }]);
  await database.withShop(shop, (tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'amount', label: 'payment', value: 50000 }));
  return { customerId, appointmentId, cardId };
}

async function approve({ cardId }, extra = {}, key = randomUUID(), ownerShop = shop, resolver = service()) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { action: 'approve', completionStep: 'all', customerVersion: 1, cardVersion: 1, ...extra };
  const result = await resolver.resolve(database, ownerShop, cardId, {
    method: 'POST', url: `/api/actions/${cardId}/resolve`, headers: { 'idempotency-key': key }, body,
  }, response);
  return { result, response };
}



async function fillIn(cardId, extra = {}, key = randomUUID(), ownerShop = shop) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { action: 'submit_fill_in', cardVersion: 1, customerVersion: 1, ...extra };
  const result = await service().resolve(database, ownerShop, cardId, {
    method: 'POST', url: `/api/actions/${cardId}/resolve`, headers: { 'idempotency-key': key }, body,
  }, response);
  return { result, response };
}

const list = (ownerShop = shop) => database.withShop(ownerShop, (tx) => listCompletionActions(tx, ownerShop, {}));

async function followUpFor(card) {
  const { result } = await approve(card);
  assert.equal(result.message.reason, 'missing_phone');
  return result.message.followUpCardId;
}

test('목록은 [빈칸 채우기] 카드를 고객 번호·확정 차감과 함께 내려 주고 다른 매장에는 안 보인다', async () => {
  const card = await fixture();
  const followUpId = await followUpFor(card);
  const { items } = await list();
  const item = items.find(({ id }) => id === followUpId);
  assert.equal(item.kind, 'sms_follow_up');
  assert.equal(item.category, 'missing_phone');
  assert.equal(item.customerPhone, null);
  assert.equal(item.sourceCardId, card.cardId);
  assert.deepEqual(item.confirmedDeduction, { kind: 'amount', amount: 30000, walletBalance: 20000 });
  assert.match(item.appointmentStartAt, /Z$/);
  assert.ok(!items.some(({ id }) => id === card.cardId), '승인한 완료 카드는 빠진다');
  assert.ok(!(await list(otherShop)).items.some(({ id }) => id === followUpId));
});

test('번호를 채우면 고객 번호를 저장하고 확정 차감 기준 사후 문자를 원래 완료 카드 이름으로 한 번만 쌓는다', async () => {
  const card = await fixture();
  const followUpId = await followUpFor(card);
  const key = randomUUID();
  const [first, again] = [await fillIn(followUpId, { customerPhone: '010-0000-0201' }, key), await fillIn(followUpId, { customerPhone: '010-0000-0201' }, key)];
  assert.deepEqual(first.result, again.result);
  assert.equal(again.response.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual([first.result.outcome, first.result.cardStatus, first.result.message.status], ['follow_up', 'resolved', 'queued']);
  const { rows } = await admin.query(`SELECT recipient_phone, rendered_body, operation_key FROM crm.sms_messages WHERE action_card_id = $1`, [card.cardId]);
  assert.deepEqual(rows, [{ recipient_phone: '01000000201', rendered_body: '30,000원 / 20,000원\n문의 010-0000-0000',
    operation_key: `post_visit_${card.appointmentId}_1` }]);
  const { rows: [owner] } = await admin.query('SELECT phone, version FROM crm.customer WHERE id = $1', [card.customerId]);
  assert.deepEqual(owner, { phone: '01000000201', version: 2 });
  assert.ok(!(await list()).items.some(({ id }) => id === followUpId), '처리한 카드는 목록에서 빠진다');
  await assert.rejects(fillIn(followUpId, { cardVersion: first.result.cardVersion, customerVersion: 2 }), { status: 409, code: 'INVALID_TRANSITION' });
});

test('번호 없이 보내면 카드는 대기로 남고, 구버전·다른 매장·잘못된 본문은 쓰기 없이 거절한다', async () => {
  const card = await fixture();
  const followUpId = await followUpFor(card);
  const { result } = await fillIn(followUpId);
  assert.deepEqual([result.outcome, result.cardStatus, result.message.reason], ['follow_up', 'pending', 'missing_phone']);
  await assert.rejects(fillIn(followUpId, { cardVersion: 2 }), { status: 409, code: 'VERSION_CONFLICT' });
  await assert.rejects(fillIn(followUpId, { customerVersion: 2 }), { status: 409, code: 'VERSION_CONFLICT' });
  await assert.rejects(fillIn(followUpId, {}, randomUUID(), otherShop), { status: 404 });
  await assert.rejects(fillIn(followUpId, { walletOverride: { instrument: 'skipped' } }), { status: 422 });
  await assert.rejects(fillIn(followUpId, { customerPhone: '123' }), { status: 422 });
  await assert.rejects(fillIn(card.cardId), { status: 409, code: 'INVALID_TRANSITION' });
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM crm.sms_messages WHERE action_card_id = $1', [card.cardId]);
  assert.equal(rows[0].n, 0);
});

test('다른 고객이 쓰는 번호는 409 PHONE_IN_USE로 막고 카드·문자를 그대로 둔다', async () => {
  const card = await fixture();
  const followUpId = await followUpFor(card);
  await customer('01000000202');
  await assert.rejects(fillIn(followUpId, { customerPhone: '01000000202' }), { status: 409, code: 'PHONE_IN_USE' });
  const { rows: [row] } = await admin.query('SELECT status FROM crm.action_cards WHERE id = $1', [followUpId]);
  assert.equal(row.status, 'pending');
});

test('완료가 되돌려져 회차가 바뀌었으면 보내지 않고 카드를 failed(target_changed)로 닫는다', async () => {
  const card = await fixture();
  const followUpId = await followUpFor(card);
  await admin.query("UPDATE crm.appointment_m1 SET status = 'scheduled', cycle_seq = cycle_seq + 1 WHERE id = $1", [card.appointmentId]);
  const { result } = await fillIn(followUpId, { customerPhone: '01000000203' });
  assert.deepEqual([result.outcome, result.cardStatus], ['failed', 'failed']);
  const { rows: [owner] } = await admin.query('SELECT phone FROM crm.customer WHERE id = $1', [card.customerId]);
  assert.equal(owner.phone, null, '번호도 저장하지 않는다');
});

test('병합 선택 카드는 원래 완료 카드가 대기일 때만 목록에 보이고 처리 요청은 409다', async () => {
  const card = await fixture();
  const other = await customer('01000000204');
  const { result } = await approve(card, { customerPhone: '01000000204' });
  const choiceId = result.choiceCard.id;
  const item = (await list()).items.find(({ id }) => id === choiceId);
  assert.equal(item.kind, 'choice');
  assert.equal(item.category, 'merge_customers');
  assert.deepEqual(item.conflictingCustomer, { id: other, name: 'Synthetic', phone: '01000000204', active: true });
  assert.ok((await list()).items.some(({ id }) => id === card.cardId), '완료 카드도 그대로 대기');
  await assert.rejects(fillIn(choiceId), { status: 409, code: 'INVALID_TRANSITION' });
  await approve(card, { customerPhone: '01000000205' });
  assert.ok(!(await list()).items.some(({ id }) => id === choiceId), '다른 번호로 승인하면 병합 카드는 숨는다');
});
