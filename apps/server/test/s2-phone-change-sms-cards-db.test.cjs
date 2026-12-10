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
const [shop] = shops;
const menu = randomUUID();
// 번호 변경·수신 거부의 문자 취소는 실제 CustomerSmsSync(#135)를 그대로 탄다.
const customers = new CustomerService(new CustomerSmsSync());
const service = (queuePostVisit = queueApprovedPostVisit) =>
  new CompletionResolveService(new AppointmentM1Service(), customers, wallet, { cancelPreVisit, queuePostVisit });

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S2-14 shop'), ($2, 'S2-14 other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
  await admin.query("INSERT INTO crm.shop_settings (shop_id) VALUES ($1) ON CONFLICT DO NOTHING", [shop]);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    // 다시 보내기 카드 ↔ 문자가 서로를 가리킨다: 그 카드로 쌓은 문자 → 카드 → 나머지 순서로 지운다.
    // 다시 보낸 문자가 또 다른 다시 보내기 카드의 출처일 수 있어 끝(아무도 안 가리키는 것)부터 반복해 지운다.
    for (let i = 0; i < 10; i++) {
      await admin.query(`DELETE FROM crm.action_cards c WHERE c.shop_id = ANY($1) AND c.source_sms_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM crm.sms_messages m WHERE m.action_card_id = c.id)`, [shops]);
      await admin.query(`DELETE FROM crm.sms_messages m WHERE m.shop_id = ANY($1)
        AND m.action_card_id IN (SELECT id FROM crm.action_cards WHERE source_sms_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM crm.action_cards r WHERE r.source_sms_id = m.id)`, [shops]);
    }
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




async function fillIn(cardId, extra = {}, key = randomUUID(), fixed) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const { rows: [{ version: customerVersion }] } = await admin.query(
    'SELECT u.version FROM crm.action_cards c JOIN crm.customer u ON u.id = c.customer_id WHERE c.id = $1', [cardId]);
  const { rows: [{ version: cardVersion }] } = await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [cardId]);
  const body = fixed ?? { action: 'submit_fill_in', cardVersion, customerVersion, ...extra };
  return (await service().resolve(database, shop, cardId, {
    method: 'POST', url: `/api/actions/${cardId}/resolve`, headers: { 'idempotency-key': key }, body,
  }, response));
}

async function version(customerId) {
  return (await admin.query('SELECT version FROM crm.customer WHERE id = $1', [customerId])).rows[0].version;
}
const changePhone = async (customerId, phone) => database.withShop(shop, async (tx) =>
  customers.update(tx, shop, customerId, { version: await version(customerId), phone }));
const optOut = async (customerId, smsOptOut) => database.withShop(shop, async (tx) =>
  customers.setSmsOptOut(tx, shop, customerId, { version: await version(customerId), smsOptOut }));
const list = () => database.withShop(shop, (tx) => listCompletionActions(tx, shop, {}));
const cardsOf = async (customerId) => (await admin.query(`SELECT follow_up_reason AS reason, status, dismiss_reason
  FROM crm.action_cards WHERE customer_id = $1 AND kind = 'sms_follow_up' ORDER BY created_at, id`, [customerId])).rows;

async function approvedWithQueuedSms(phone) {
  const card = await fixture(phone);
  const { result } = await approve(card);
  assert.equal(result.message.status, 'queued');
  return card;
}

test('번호를 바꾸면 대기 중이던 승인 사후 문자마다 새 번호 [다시 보내기] 카드가 생기고, 처리하면 같은 본문이 새 번호로 쌓인다', async () => {
  const card = await approvedWithQueuedSms('01000000301');
  await changePhone(card.customerId, '010-0000-0302');
  assert.deepEqual(await cardsOf(card.customerId), [{ reason: 'phone_changed', status: 'pending', dismiss_reason: null }]);
  const item = (await list()).items.find((i) => i.customerId === card.customerId);
  assert.deepEqual([item.kind, item.category, item.customerPhone, item.messagePreview],
    ['sms_follow_up', 'phone_changed', '01000000302', '30,000원 / 20,000원\n문의 010-0000-0000']);
  const key = randomUUID();
  const body = { action: 'submit_fill_in', cardVersion: item.cardVersion, customerVersion: item.customerVersion };
  const result = await fillIn(item.id, {}, key, body);
  assert.deepEqual([result.outcome, result.cardStatus, result.message.status], ['follow_up', 'resolved', 'queued']);
  assert.deepEqual(await fillIn(item.id, {}, key, body), result, '같은 키는 재생');
  const { rows } = await admin.query(`SELECT recipient_phone, rendered_body, status, cancel_reason FROM crm.sms_messages
    WHERE appointment_id = $1 ORDER BY created_at`, [card.appointmentId]);
  assert.deepEqual(rows, [
    { recipient_phone: '01000000301', rendered_body: '30,000원 / 20,000원\n문의 010-0000-0000', status: 'cancelled', cancel_reason: 'phone_changed' },
    { recipient_phone: '01000000302', rendered_body: '30,000원 / 20,000원\n문의 010-0000-0000', status: 'queued', cancel_reason: null },
  ]);
});

test('처리 전에 번호가 또 바뀌면 옛 카드는 무효가 되고 새 번호 카드 한 장만 남는다. 보낸 뒤 바뀌면 그 문자로 다시 만든다', async () => {
  const card = await approvedWithQueuedSms('01000000311');
  await changePhone(card.customerId, '01000000312');
  await changePhone(card.customerId, '01000000313');
  assert.deepEqual(await cardsOf(card.customerId), [
    { reason: 'phone_changed', status: 'dismissed', dismiss_reason: 'phone_changed' },
    { reason: 'phone_changed', status: 'pending', dismiss_reason: null },
  ]);
  const pending = (await list()).items.find((i) => i.customerId === card.customerId);
  await fillIn(pending.id);
  await changePhone(card.customerId, '01000000314');
  const reasons = await cardsOf(card.customerId);
  assert.equal(reasons.filter(({ status }) => status === 'pending').length, 1, '다시 보낸 문자가 취소돼도 한 장');
});

test('새 번호가 유선번호거나 없으면 카드를 만들지 않고, 휴대폰 번호가 들어오면 그때 만든다', async () => {
  const card = await approvedWithQueuedSms('01000000321');
  await changePhone(card.customerId, '02-0000-0321');
  assert.deepEqual(await cardsOf(card.customerId), []);
  await changePhone(card.customerId, null);
  assert.deepEqual(await cardsOf(card.customerId), []);
  await changePhone(card.customerId, '01000000322');
  assert.deepEqual(await cardsOf(card.customerId), [{ reason: 'phone_changed', status: 'pending', dismiss_reason: null }]);
});

test('[다시 보내기]는 번호를 받지 않고(422), 완료를 되돌렸으면 다시 만들지 않는다', async () => {
  const card = await approvedWithQueuedSms('01000000331');
  await changePhone(card.customerId, '01000000332');
  const item = (await list()).items.find((i) => i.customerId === card.customerId);
  await assert.rejects(fillIn(item.id, { customerPhone: '01000000333' }), { status: 422 });

  const reverted = await approvedWithQueuedSms('01000000334');
  await admin.query("UPDATE crm.appointment_m1 SET status = 'scheduled', cycle_seq = cycle_seq + 1 WHERE id = $1", [reverted.appointmentId]);
  await changePhone(reverted.customerId, '01000000335');
  assert.deepEqual(await cardsOf(reverted.customerId), []);
});

test('번호가 바뀌어도 [빈칸 채우기](번호 없음) 카드는 살아 있다', async () => {
  const card = await fixture();
  const { result } = await approve(card);
  assert.equal(result.message.reason, 'missing_phone');
  await changePhone(card.customerId, '01000000341');
  assert.deepEqual(await cardsOf(card.customerId), [{ reason: 'missing_phone', status: 'pending', dismiss_reason: null }]);
});

test('수신 거부를 켜면 그 고객의 미승인 문자 카드가 전부 무효가 되고, 끄고 번호를 바꾸면 다시 만든다(S2-13)', async () => {
  const card = await approvedWithQueuedSms('01000000351');
  await changePhone(card.customerId, '01000000352');
  const missing = await fixture();
  await approve(missing);
  await optOut(card.customerId, true);
  await optOut(missing.customerId, true);
  assert.deepEqual(await cardsOf(card.customerId), [{ reason: 'phone_changed', status: 'dismissed', dismiss_reason: 'sms_opt_out' }]);
  assert.deepEqual(await cardsOf(missing.customerId), [{ reason: 'missing_phone', status: 'dismissed', dismiss_reason: 'sms_opt_out' }]);
  await optOut(card.customerId, false);
  await changePhone(card.customerId, '01000000353');
  assert.equal((await cardsOf(card.customerId)).length, 1, '수신 거부로 닫힌 문자는 다시 만들지 않는다');
});

test('PATCH 한 번에 번호 변경과 수신 거부 켜기가 오면 수신 거부 취소가 먼저다 — 거부를 끄고 번호를 또 바꿔도 [다시 보내기]가 생기지 않는다', async () => {
  const card = await approvedWithQueuedSms('01000000361');
  const patch = async (body) => database.withShop(shop, async (tx) =>
    customers.update(tx, shop, card.customerId, { version: await version(card.customerId), ...body }));
  const saved = await patch({ phone: '01000000362', smsOptOut: true });
  assert.deepEqual([saved.phone, saved.smsOptOut], ['01000000362', true]);
  const { rows } = await admin.query(`SELECT status, cancel_reason FROM crm.sms_messages WHERE appointment_id = $1 ORDER BY created_at`,
    [card.appointmentId]);
  assert.deepEqual(rows, [{ status: 'cancelled', cancel_reason: 'sms_opt_out' }]);
  assert.deepEqual(await cardsOf(card.customerId), []);
  await patch({ smsOptOut: false });
  await patch({ phone: '01000000363' });
  assert.deepEqual(await cardsOf(card.customerId), [], '수신 거부로 닫힌 문자는 다시 만들지 않는다');
});

test('미접수 재시도 대기 중인 사후 문자도 번호를 바꾸면 취소되고 [다시 보내기] 카드가 한 장만 생긴다', async () => {
  const card = await approvedWithQueuedSms('01000000391');
  await admin.query(`UPDATE crm.sms_messages SET claimed_at = now(), quota_reserved_at = now(), retry_count = 1
    WHERE appointment_id = $1`, [card.appointmentId]);
  await changePhone(card.customerId, '01000000392');
  const { rows: [sms] } = await admin.query(`SELECT status, cancel_reason, retry_count, quota_reserved_at IS NOT NULL AS quota
    FROM crm.sms_messages WHERE appointment_id = $1`, [card.appointmentId]);
  assert.deepEqual(sms, { status: 'cancelled', cancel_reason: 'phone_changed', retry_count: 1, quota: true });
  assert.deepEqual(await cardsOf(card.customerId), [{ reason: 'phone_changed', status: 'pending', dismiss_reason: null }]);
  await changePhone(card.customerId, '01000000393');
  assert.equal((await cardsOf(card.customerId)).filter(({ status }) => status === 'pending').length, 1);
});

test('발송 중(sending)인 사후 문자는 번호를 바꿔도 취소하지 않고 카드도 만들지 않는다', async () => {
  const card = await approvedWithQueuedSms('01000000394');
  await admin.query(`UPDATE crm.sms_messages SET status = 'sending', claimed_at = now(), quota_reserved_at = now()
    WHERE appointment_id = $1`, [card.appointmentId]);
  await changePhone(card.customerId, '01000000395');
  const { rows: [sms] } = await admin.query('SELECT status FROM crm.sms_messages WHERE appointment_id = $1', [card.appointmentId]);
  assert.equal(sms.status, 'sending');
  assert.deepEqual(await cardsOf(card.customerId), []);
});

// BEA-218: 문자·카드 변경도 원래 완료 카드의 trace에 인과(causation)로 이어진다.
async function traceAfterQueue(traceId) {
  const { rows } = await admin.query(`SELECT id, causation_id, event_type || ':' || result_code AS event
    FROM crm.action_logs WHERE trace_id = $1 ORDER BY recorded_at, id`, [traceId]);
  const label = new Map(rows.map(({ id, event }) => [id, event]));
  const start = rows.findIndex(({ event }) => event === 'post_visit_queue:queued');
  return rows.slice(start).map(({ event, causation_id }) => [event, label.get(causation_id) ?? null]);
}

test('[BEA-218] 번호 변경: 사후 문자 취소 → [다시 보내기] 카드 생성·무효가 완료 카드 trace에 이어진다', async () => {
  const card = await approvedWithQueuedSms('01000000396');
  await changePhone(card.customerId, '01000000397');
  await changePhone(card.customerId, '01000000398');
  assert.deepEqual(await traceAfterQueue(card.cardId), [
    ['post_visit_queue:queued', 'completion_approval:approved'],
    ['post_visit_cancel:phone_changed', 'post_visit_queue:queued'],
    ['follow_up_card:created', 'post_visit_cancel:phone_changed'],
    ['follow_up_card:dismissed', 'follow_up_card:created'],
    ['follow_up_card:created', 'post_visit_cancel:phone_changed'],
  ]);
});
