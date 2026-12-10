require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppointmentM1Controller } = require('../dist/appointments-m1/appointment-m1.controller.js');
const { signCookie } = require('../dist/owner-session.js');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { DatabaseService } = require('../dist/database.service.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');
const { previewCompletionAction } = require('../dist/actions/completion-read.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop] = shops;
const menu = randomUUID();
const owner = randomUUID();
const secret = 'cd'.repeat(32);
const authEnv = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: secret,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(authEnv).map((key) => [key, process.env[key]]));
const cookie = 'bv_session=' + signCookie(Buffer.from(secret, 'hex'), 'owner-session', `${owner}:${shop}`, 600);
let app;
let base;
const service = (queuePostVisit = queueApprovedPostVisit) =>
  new CompletionResolveService(new AppointmentM1Service(), new CustomerService(), wallet, { cancelPreVisit, queuePostVisit });

before(async () => {
  for (const [key, value] of Object.entries(authEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S6 revert shop'), ($2, 'S6 revert other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2)', [shop, owner]);
  class TestModule {}
  Module({ controllers: [AppointmentM1Controller], providers: [DatabaseService, AppointmentM1Service] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  try {
    await app?.close();
    await database.onModuleDestroy();
    const tables = ['sms_messages', 'action_logs', 'action_cards', 'wallet_entry', 'customer_pass', 'appointment_m1',
      'customer', 'menu', 'sms_templates', 'shop_settings', 'idempotency_key', 'user_membership'];
    for (const table of tables) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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


async function setStatus(appointmentId, status) {
  const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.appointment_m1 WHERE id = $1', [appointmentId]);
  const response = await fetch(`${base}/api/appointments/${appointmentId}`, {
    method: 'PATCH',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ version, status }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function snapshot({ appointmentId, cardId }) {
  const { rows: [row] } = await admin.query(`SELECT a.status, a.cycle_seq,
      c.status AS card, c.dismiss_reason AS "cardReason",
      (SELECT json_agg(json_build_object('status', m.status, 'reason', m.cancel_reason)) FROM crm.sms_messages m WHERE m.appointment_id = a.id) AS sms,
      (SELECT count(*)::int FROM crm.wallet_entry w WHERE w.appointment_id = a.id AND w.label = 'deduct') AS debits
    FROM crm.appointment_m1 a JOIN crm.action_cards c ON c.id = $2 WHERE a.id = $1`, [appointmentId, cardId]);
  return row;
}

const approvedWithSms = async (phone) => {
  const card = await fixture(phone);
  const { result } = await approve(card);
  assert.equal(result.message.status, 'queued');
  return card;
};

for (const to of ['scheduled', 'cancelled', 'no_show']) {
  test(`완료 → ${to}: 승인 카드는 reverted, 회차 +1, 대기 사후 문자 취소, 차감은 남기고 경고로 알린다`, async () => {
    const card = await approvedWithSms(`0100000040${['scheduled', 'cancelled', 'no_show'].indexOf(to)}`);
    const saved = await setStatus(card.appointmentId, to);
    const { rows: [debit] } = await admin.query("SELECT id FROM crm.wallet_entry WHERE appointment_id = $1 AND label = 'deduct'", [card.appointmentId]);
    assert.deepEqual(saved.warnings, [{ code: 'LINKED_DEDUCTION_REMAINS', relatedIds: [debit.id] }]);
    assert.deepEqual(await snapshot(card), { status: to, cycle_seq: 2, card: 'dismissed', cardReason: 'reverted',
      sms: [{ status: 'cancelled', reason: 'appointment_reverted' }], debits: 1 });
  });
}

test('재시도 대기(claimed_at 유지 queued) 사후 문자도 취소한다', async () => {
  const card = await approvedWithSms('01000000412');
  await admin.query("UPDATE crm.sms_messages SET claimed_at = now() WHERE appointment_id = $1", [card.appointmentId]);
  const saved = await setStatus(card.appointmentId, 'cancelled');
  assert.deepEqual(saved.warnings.map(({ code }) => code), ['LINKED_DEDUCTION_REMAINS']);
  assert.deepEqual((await snapshot(card)).sms, [{ status: 'cancelled', reason: 'appointment_reverted' }]);
});

for (const [index, status] of ['sending', 'sent', 'unknown'].entries()) {
  test(`공급자에 나간(${status}) 사후 문자는 취소하지 않고 POST_VISIT_ALREADY_SENT로 알린다`, async () => {
    const card = await approvedWithSms(`0100000044${index}`);
    const { rows: [message] } = await admin.query(
      'UPDATE crm.sms_messages SET status = $2, claimed_at = now() WHERE appointment_id = $1 RETURNING id',
      [card.appointmentId, status]);
    const saved = await setStatus(card.appointmentId, 'cancelled');
    assert.deepEqual(saved.warnings.map(({ code }) => code), ['LINKED_DEDUCTION_REMAINS', 'POST_VISIT_ALREADY_SENT']);
    assert.deepEqual(saved.warnings[1].relatedIds, [message.id]);
    assert.deepEqual((await snapshot(card)).sms, [{ status, reason: null }]);
  });
}

test('되돌리면 그 예약의 대기 [빈칸 채우기] 카드도 무효가 된다', async () => {
  const card = await fixture();
  const { result } = await approve(card);
  await setStatus(card.appointmentId, 'scheduled');
  const { rows: [follow] } = await admin.query('SELECT status, dismiss_reason FROM crm.action_cards WHERE id = $1', [result.message.followUpCardId]);
  assert.deepEqual(follow, { status: 'dismissed', dismiss_reason: 'reverted' });
});

test('예정 → 완료(수동)는 되돌리기가 아니라 회차·경고가 그대로다', async () => {
  const card = await fixture('01000000421');
  const saved = await setStatus(card.appointmentId, 'completed');
  assert.deepEqual(saved.warnings, []);
  const row = await snapshot(card);
  assert.deepEqual([row.status, row.cycle_seq, row.card, row.cardReason], ['completed', 1, 'dismissed', 'status_changed']);
});

test('상태 PATCH는 수동 완료 때 사전 문자를 취소하고 예정으로 돌아올 때 다시 예약한다', async () => {
  const customerId = await customer('01000000422');
  const appointmentId = randomUUID();
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'pre_visit', 'Synthetic reminder')", [shop]);
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, start_at, duration_min, status, created_source)
    VALUES ($1, $2, $3, now() + interval '7 days', 60, 'cancelled', 'web_manual')`, [appointmentId, shop, customerId]);
  const reminder = async () => (await admin.query(`SELECT id, status, cancel_reason FROM crm.sms_messages
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto'`, [shop, appointmentId])).rows;
  await setStatus(appointmentId, 'scheduled');
  const [first] = await reminder();
  assert.equal(first.status, 'scheduled');
  await setStatus(appointmentId, 'completed');
  assert.deepEqual(await reminder(), [{ id: first.id, status: 'cancelled', cancel_reason: 'appointment_completed' }]);
  await setStatus(appointmentId, 'scheduled');
  assert.deepEqual(await reminder(), [{ id: first.id, status: 'scheduled', cancel_reason: null }]);
});

test('되돌린 뒤 새 회차 카드를 미리 보면 앞 회차 차감이 남아 있어 DUPLICATE_DEDUCTION 경고가 붙는다', async () => {
  const card = await approvedWithSms('01000000431');
  await setStatus(card.appointmentId, 'scheduled');
  const cardId = randomUUID();
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, cycle_seq, available_at, initial_deduction)
    SELECT $1, shop_id, customer_id, id, version, cycle_seq, now(), $3 FROM crm.appointment_m1 WHERE id = $2`,
  [cardId, card.appointmentId, { instrument: 'prepaid', quantity: 30000 }]);
  const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.customer WHERE id = $1', [card.customerId]);
  const preview = await database.withShop(shop, (tx) => previewCompletionAction(tx, shop, cardId, { cardVersion: 1, customerVersion: version }));
  assert.ok(preview.warnings.some(({ code }) => code === 'DUPLICATE_DEDUCTION'));
});

test('[BEA-218] 되돌리기와 그로 인한 사후 문자 취소가 완료 카드 trace에 이어진다', async () => {
  const card = await approvedWithSms('01000000450');
  await setStatus(card.appointmentId, 'scheduled');
  const { rows } = await admin.query(`SELECT id, causation_id, event_type || ':' || result_code AS event
    FROM crm.action_logs WHERE trace_id = $1 ORDER BY recorded_at, id`, [card.cardId]);
  const label = new Map(rows.map(({ id, event }) => [id, event]));
  const tail = rows.slice(rows.findIndex(({ event }) => event === 'post_visit_queue:queued'));
  assert.deepEqual(tail.map(({ event, causation_id }) => [event, label.get(causation_id) ?? null]), [
    ['post_visit_queue:queued', 'completion_approval:approved'],
    ['completion_revert:reverted', 'completion_approval:approved'],
    ['post_visit_cancel:appointment_reverted', 'completion_revert:reverted'],
  ]);
});
