// F02-a 완료 카드 차감취소(설계 18, D-71·D-79, 카본 12/06 결정 10) — 실제 PostgreSQL + Nest 앱. 합성 데이터만(절대 규칙 8).
// 원래 차감은 그대로, 같은 크기의 deduct_cancel 하나. 한 번만·24시간 안·완료 카드 차감만. 보내기 전 사후 문자는 함께 취소한다.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client, Pool } = require('pg');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppointmentM1Controller } = require('../dist/appointments-m1/appointment-m1.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { DatabaseService } = require('../dist/database.service.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { dispatchSmsForShop } = require('../dist/sms/sms-dispatch.js');
const { signCookie } = require('../dist/owner-session.js');
const { WalletController } = require('../dist/wallet/wallet.controller.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
// 발송 워커 역할(bv_system). CI에는 DATABASE_SYSTEM_URL이 없어 sms-dispatch 테스트와 같이 역할을 바꿔 쓴다.
const systemPool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
const systemDb = {
  async withSystem(run) {
    const client = await systemPool.connect();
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
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const [owner, otherOwner, menu] = [randomUUID(), randomUUID(), randomUUID()];
const secret = 'cd'.repeat(32);
const authEnv = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: secret,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(authEnv).map((key) => [key, process.env[key]]));
const cookieOf = (user, shopId) => 'bv_session=' + signCookie(Buffer.from(secret, 'hex'), 'owner-session', `${user}:${shopId}`, 600);
const ownerCookie = cookieOf(owner, shop);
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const customers = new CustomerService(new CustomerSmsSync());
const resolver = new CompletionResolveService(new AppointmentM1Service(), customers, wallet,
  { cancelPreVisit, queuePostVisit: queueApprovedPostVisit });
let app;
let base;

before(async () => {
  for (const [key, value] of Object.entries(authEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'F02a shop'), ($2, 'F02a other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shop, owner, otherShop, otherOwner]);
  class TestModule {}
  Module({ controllers: [WalletController, AppointmentM1Controller], providers: [DatabaseService, WalletService, AppointmentM1Service] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  try {
    await app?.close();
    await database.onModuleDestroy();
    await systemPool.end();
    // [다시 보내기] 카드가 원래 문자를 가리킨다(source_sms_id) — 카드를 먼저 지운다. 이 파일은 그 카드로 문자를 쌓지 않는다.
    await admin.query('DELETE FROM crm.action_cards WHERE shop_id = ANY($1) AND source_sms_id IS NOT NULL', [shops]);
    const tables = ['sms_messages', 'action_logs', 'action_cards', 'wallet_entry_revision', 'wallet_entry', 'customer_pass', 'appointment_m1',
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

async function call(method, path, { cookie = ownerCookie, body, key = randomUUID(), accept = ENVELOPE } = {}) {
  const headers = { Cookie: cookie, Accept: accept };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json(), replayed: res.headers.get('idempotent-replayed') };
}
const cancel = (entryId, opts = {}) => call('POST', `/api/wallet-entries/${entryId}/cancellations`, { body: { version: 1 }, ...opts });
const errorCode = (res) => res.body.error?.code;
const patch = (card, body) => call('PATCH', `/api/customers/${card.customerId}/wallet/entries/${card.debitId}`, { body: { version: 1, ...body } });
// D-151: 완료 카드 차감의 금액을 고치거나 지워도 차감취소와 같게 사후 문자를 정리한다. 메모만 고친 수정은 아니다(D-156, 맨 아래 테스트).
const EDITS = [['금액 고치기', (card) => patch(card, { value: 25000 })], ['지움', (card) => patch(card, { voided: true })]];
const CHANGES = [['차감취소', (card) => cancel(card.debitId)], ...EDITS];

/** 고객(선불 50,000원) + 끝나 가는 예약 + 완료 카드. pass를 주면 그 횟수권 1회 차감 카드. */
async function fixture({ phone = null, pass = false } = {}) {
  const customerId = randomUUID();
  const appointmentId = randomUUID();
  const cardId = randomUUID();
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, 'Synthetic', $3, 'web_manual')",
    [customerId, shop, phone]);
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - interval '56 min', 60, 'web_manual')`, [appointmentId, shop, customerId, menu]);
  await database.withShop(shop, (tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'amount', label: 'payment', value: 50000 }));
  const passId = pass ? (await database.withShop(shop, (tx) => wallet.issuePass(tx, shop,
    { customerId, name: '합성 10회권', menuId: menu, sessions: 10, isPrimary: true }))).id : null;
  const deduction = pass ? { instrument: 'pass', quantity: 1, passId } : { instrument: 'prepaid', quantity: 30000 };
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shop, customerId, appointmentId, deduction]);
  return { customerId, appointmentId, cardId, passId };
}

async function approve(cardId) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { action: 'approve', completionStep: 'all', customerVersion: 1, cardVersion: 1 };
  return resolver.resolve(database, shop, cardId, {
    method: 'POST', url: `/api/actions/${cardId}/resolve`, headers: { 'idempotency-key': randomUUID() }, body,
  }, response);
}

/** 승인까지 마친 완료 차감. */
async function approved(options) {
  const card = await fixture(options);
  const result = await approve(card.cardId);
  const { rows: [debit] } = await admin.query(
    "SELECT id FROM crm.wallet_entry WHERE appointment_id = $1 AND label = 'deduct' ORDER BY created_at DESC LIMIT 1", [card.appointmentId]);
  return { ...card, result, debitId: debit.id };
}

const smsOf = async (appointmentId) => (await admin.query(
  'SELECT id, status, cancel_reason AS reason FROM crm.sms_messages WHERE appointment_id = $1 ORDER BY created_at, id', [appointmentId])).rows;

test('선불금 완료 차감 취소: 같은 크기의 반대 거래 하나, 잔액 복구, 원래 거래는 그대로, 대기 사후 문자 취소', async () => {
  const card = await approved({ phone: '01000000801' });
  const { rows: [before] } = await admin.query('SELECT * FROM crm.wallet_entry WHERE id = $1', [card.debitId]);
  const [queued] = await smsOf(card.appointmentId);
  assert.equal(queued.status, 'queued');

  const listed = await call('GET', `/api/customers/${card.customerId}/wallet/entries?unitType=amount`);
  const deductRow = listed.body.data.walletEntries.find((e) => e.id === card.debitId);
  assert.equal(deductRow.cancellableUntil, new Date(before.created_at.getTime() + 86_400_000).toISOString());

  const res = await cancel(card.debitId);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { walletEntry, warnings } = res.body.data;
  assert.deepEqual(
    [walletEntry.label, walletEntry.signedDelta, walletEntry.unitType, walletEntry.appointmentId, walletEntry.cycleSeq,
      walletEntry.reversesEntryId, walletEntry.cancellableUntil, walletEntry.prepaidBalance],
    ['deduct_cancel', 30000, 'amount', card.appointmentId, 1, card.debitId, null, 50000]);
  assert.deepEqual(warnings, [{ code: 'POST_VISIT_CANCELLED', relatedIds: [queued.id] }]);
  assert.deepEqual(await smsOf(card.appointmentId), [{ id: queued.id, status: 'cancelled', reason: 'deduction_cancelled' }]);
  const { rows: [after] } = await admin.query('SELECT * FROM crm.wallet_entry WHERE id = $1', [card.debitId]);
  assert.deepEqual(after, before, '원래 차감은 고치지 않는다');
  const { rows: [appointment] } = await admin.query('SELECT status FROM crm.appointment_m1 WHERE id = $1', [card.appointmentId]);
  assert.equal(appointment.status, 'completed', '관리 완료는 그대로');

  const relisted = await call('GET', `/api/customers/${card.customerId}/wallet/entries?unitType=amount`);
  const byId = new Map(relisted.body.data.walletEntries.map((e) => [e.id, e]));
  assert.equal(byId.get(card.debitId).cancellableUntil, null);
  assert.equal(byId.get(walletEntry.id).reversesEntryId, card.debitId);

  const { rows } = await admin.query(`SELECT id, causation_id, event_type || ':' || result_code AS event
    FROM crm.action_logs WHERE trace_id = $1 ORDER BY recorded_at, id`, [card.cardId]);
  const label = new Map(rows.map(({ id, event }) => [id, event]));
  assert.deepEqual(rows.slice(-2).map(({ event, causation_id }) => [event, label.get(causation_id) ?? null]), [
    ['deduct_cancel:cancelled', 'completion_approval:approved'],
    ['post_visit_cancel:deduction_cancelled', 'deduct_cancel:cancelled'],
  ]);
});

test('같은 차감은 한 번만: 같은 키는 처음 결과 재생, 다른 키는 409 DEDUCT_ALREADY_CANCELLED', async () => {
  const card = await approved();
  const key = randomUUID();
  const first = await cancel(card.debitId, { key });
  assert.equal(first.status, 201);
  const replay = await cancel(card.debitId, { key });
  assert.deepEqual([replay.status, replay.replayed, replay.body.data.walletEntry.id], [201, 'true', first.body.data.walletEntry.id]);
  const again = await cancel(card.debitId);
  assert.deepEqual([again.status, errorCode(again), again.body.error.details], [409, 'DEDUCT_ALREADY_CANCELLED',
    { cancelEntryId: first.body.data.walletEntry.id }]);
  const { rows } = await admin.query('SELECT id FROM crm.wallet_entry WHERE reverses_entry_id = $1', [card.debitId]);
  assert.equal(rows.length, 1);
});

test('다른 키로 동시에 두 번 눌러도 반대 거래는 하나', async () => {
  const card = await approved();
  const results = await Promise.all([cancel(card.debitId), cancel(card.debitId)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const { rows } = await admin.query('SELECT id FROM crm.wallet_entry WHERE reverses_entry_id = $1', [card.debitId]);
  assert.equal(rows.length, 1);
});

test('횟수권 완료 차감 취소: +1회, 같은 횟수권, 잔여 횟수 복구. 대기 보완 카드도 치운다', async () => {
  const card = await approved({ pass: true });
  assert.equal(card.result.message.status, 'needs_input', '번호가 없어 [빈칸 채우기] 보완 카드가 생긴다');
  const res = await cancel(card.debitId);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { walletEntry, warnings } = res.body.data;
  assert.deepEqual([walletEntry.unitType, walletEntry.passId, walletEntry.signedDelta, walletEntry.remainingSessions],
    ['sessions', card.passId, 1, 10]);
  assert.deepEqual(warnings, [{ code: 'POST_VISIT_FOLLOW_UP_DISMISSED', relatedIds: [card.result.message.followUpCardId] }]);
  const { rows: [follow] } = await admin.query('SELECT status, dismiss_reason FROM crm.action_cards WHERE id = $1',
    [card.result.message.followUpCardId]);
  assert.deepEqual(follow, { status: 'dismissed', dismiss_reason: 'deduction_cancelled' });
});

for (const [index, [status, code]] of [['sending', 'POST_VISIT_SEND_UNCONFIRMED'], ['sent', 'POST_VISIT_ALREADY_SENT'],
  ['unknown', 'POST_VISIT_SEND_UNCONFIRMED']].entries()) {
  test(`이미 나가는 중이거나 나간(${status}) 사후 문자는 그대로 두고 ${code}로 원장에게만 알린다`, async () => {
    const card = await approved({ phone: `0100000081${index}` });
    const { rows: [message] } = await admin.query(
      'UPDATE crm.sms_messages SET status = $2, claimed_at = now() WHERE appointment_id = $1 RETURNING id', [card.appointmentId, status]);
    const res = await cancel(card.debitId);
    assert.deepEqual(res.body.data.warnings, [{ code, relatedIds: [message.id] }]);
    assert.deepEqual(await smsOf(card.appointmentId), [{ id: message.id, status, reason: null }], '새 문자도, 취소도 없다');
  });
}

test('완료 카드 차감이 아니면 422 DEDUCT_NOT_CANCELLABLE — 수동 차감·결제·차감취소', async () => {
  const card = await approved();
  const manual = await database.withShop(shop, (tx) => wallet.recordManual(tx, shop,
    { customerId: card.customerId, unitType: 'amount', label: 'deduct', value: 1000 }));
  const { rows: [payment] } = await admin.query("SELECT id FROM crm.wallet_entry WHERE customer_id = $1 AND label = 'payment'", [card.customerId]);
  const cancelled = (await cancel(card.debitId)).body.data.walletEntry;
  for (const id of [manual.id, payment.id, cancelled.id]) {
    const res = await cancel(id);
    assert.deepEqual([res.status, errorCode(res)], [422, 'DEDUCT_NOT_CANCELLABLE'], id);
  }
});

test('다른 매장·없는 거래·UUID 아님·지움 표시는 404, 본문 오류는 422, 버전이 다르면 409', async () => {
  const card = await approved();
  const otherOwnerCookie = cookieOf(otherOwner, otherShop);
  for (const res of [await cancel(card.debitId, { cookie: otherOwnerCookie }), await cancel(randomUUID()), await cancel('not-a-uuid')]) {
    assert.deepEqual([res.status, errorCode(res)], [404, 'NOT_FOUND']);
  }
  const missing = await cancel(card.debitId, { body: {} });
  assert.deepEqual([missing.status, missing.body.error.details.fields], [422, [{ field: 'version', code: 'REQUIRED' }]]);
  const stale = await cancel(card.debitId, { body: { version: 2 } });
  assert.deepEqual([stale.status, errorCode(stale), stale.body.error.details], [409, 'VERSION_CONFLICT', { currentVersion: 1 }]);

  const deleted = await approved();
  await admin.query('UPDATE crm.wallet_entry SET deleted_at = now() WHERE id = $1', [deleted.debitId]);
  const res = await cancel(deleted.debitId, { body: { version: 2 } });
  assert.deepEqual([res.status, errorCode(res)], [404, 'NOT_FOUND']);
});

test('24시간 경계: 23시간 59분 전 차감은 취소되고, 24시간 1분 전 차감은 409 DEDUCT_CANCEL_EXPIRED', async () => {
  const backdate = async (id, interval) => (await admin.query(
    `UPDATE crm.wallet_entry SET created_at = clock_timestamp() - $2::interval WHERE id = $1 RETURNING version, created_at`, [id, interval])).rows[0];
  const inside = await approved();
  const { version } = await backdate(inside.debitId, '23 hours 59 minutes');
  assert.equal((await cancel(inside.debitId, { body: { version } })).status, 201);

  const outside = await approved();
  const late = await backdate(outside.debitId, '24 hours 1 minute');
  const res = await cancel(outside.debitId, { body: { version: late.version } });
  assert.deepEqual([res.status, errorCode(res), res.body.error.details], [409, 'DEDUCT_CANCEL_EXPIRED',
    { cancellableUntil: new Date(late.created_at.getTime() + 86_400_000).toISOString() }]);
});

test('완료를 되돌린 뒤에도 취소되고, 다시 완료한 새 회차의 대기 사후 문자는 건드리지 않는다', async () => {
  const card = await approved({ phone: '01000000820' });
  const setStatus = async (status) => {
    const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.appointment_m1 WHERE id = $1', [card.appointmentId]);
    const res = await call('PATCH', `/api/appointments/${card.appointmentId}`, { body: { version, status }, accept: 'application/json' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  await setStatus('scheduled');
  const secondCard = randomUUID();
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, cycle_seq, available_at, initial_deduction)
    SELECT $1, shop_id, customer_id, id, version, cycle_seq, now(), $3 FROM crm.appointment_m1 WHERE id = $2`,
  [secondCard, card.appointmentId, { instrument: 'prepaid', quantity: 30000 }]);
  // 새 회차도 선불로 차감되게 잔액을 채운다(남은 20,000원으로는 수단 선택이 필요해진다).
  await database.withShop(shop, (tx) => wallet.recordManual(tx, shop, { customerId: card.customerId, unitType: 'amount', label: 'payment', value: 50000 }));
  assert.equal((await approve(secondCard)).message.status, 'queued');

  const res = await cancel(card.debitId);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.warnings, [], '앞 회차 문자는 되돌리기가 이미 취소했다');
  const statuses = (await smsOf(card.appointmentId)).map(({ status, reason }) => `${status}:${reason}`);
  assert.deepEqual(statuses, ['cancelled:appointment_reverted', 'queued:null']);
});

test('차감취소 뒤 완료를 되돌리면 남은 차감 경고(LINKED_DEDUCTION_REMAINS)가 없다', async () => {
  const card = await approved();
  assert.equal((await cancel(card.debitId)).status, 201);
  const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.appointment_m1 WHERE id = $1', [card.appointmentId]);
  const res = await call('PATCH', `/api/appointments/${card.appointmentId}`,
    { body: { version, status: 'scheduled' }, accept: 'application/json' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(!res.body.warnings.some(({ code }) => code === 'LINKED_DEDUCTION_REMAINS'));
});

test('DB가 짝 없는 차감취소·다른 라벨의 연결·다른 매장 참조·두 번째 취소를 막는다', async () => {
  const card = await approved();
  const insert = (fields) => admin.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, unit_type, label, signed_delta, reverses_entry_id)
    VALUES ($1, $2, 'amount', $3, $4, $5)`, [fields.shop ?? shop, card.customerId, fields.label, fields.delta, fields.reverses]);
  await assert.rejects(insert({ label: 'deduct_cancel', delta: 30000, reverses: null }), /wallet_entry_reverses_pair/);
  await assert.rejects(insert({ label: 'payment', delta: 30000, reverses: card.debitId }), /wallet_entry_reverses_pair/);
  await assert.rejects(insert({ label: 'deduct_cancel', delta: 30000, reverses: randomUUID() }), /wallet_entry_reverses_fk/);
  await insert({ label: 'deduct_cancel', delta: 30000, reverses: card.debitId });
  await assert.rejects(insert({ label: 'deduct_cancel', delta: 30000, reverses: card.debitId }), /wallet_entry_one_cancel_per_deduct/);
});

const customerVersion = async (customerId) => (await admin.query('SELECT version FROM crm.customer WHERE id = $1', [customerId])).rows[0].version;
const changePhone = async (customerId, phone) => database.withShop(shop, async (tx) =>
  customers.update(tx, shop, customerId, { version: await customerVersion(customerId), phone }));
const followUpsOf = async (customerId) => (await admin.query(`SELECT id, status, dismiss_reason FROM crm.action_cards
  WHERE customer_id = $1 AND kind = 'sms_follow_up' ORDER BY created_at, id`, [customerId])).rows;

for (const [index, [name, change]] of CHANGES.entries()) test(`번호 변경 → ${name} → 번호 재변경: [다시 보내기] 카드가 다시 생기지 않고, 남은 카드를 처리해도 문자를 쌓지 않는다`, async () => {
  const card = await approved({ phone: `0100000${index}850` });
  await changePhone(card.customerId, `0100000${index}851`);
  const [resend] = await followUpsOf(card.customerId);
  assert.equal(resend.status, 'pending', '번호 변경으로 [다시 보내기] 카드가 생긴다');

  const res = await change(card);
  assert.deepEqual(res.body.data?.warnings, [{ code: 'POST_VISIT_FOLLOW_UP_DISMISSED', relatedIds: [resend.id] }], JSON.stringify(res.body));
  await changePhone(card.customerId, `0100000${index}852`);
  assert.deepEqual(await followUpsOf(card.customerId), [{ id: resend.id, status: 'dismissed', dismiss_reason: 'deduction_cancelled' }]);

  // 처리 쪽 방어: 차감이 바뀐 회차의 보완 카드가 어떻게든 대기로 남아 있어도 대상 변경으로 닫고 문자를 쌓지 않는다.
  await admin.query("UPDATE crm.action_cards SET status = 'pending', dismiss_reason = NULL, resolved_at = NULL WHERE id = $1", [resend.id]);
  const { rows: [{ version: cardVersion }] } = await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [resend.id]);
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { action: 'submit_fill_in', cardVersion, customerVersion: await customerVersion(card.customerId) };
  const result = await resolver.resolve(database, shop, resend.id, {
    method: 'POST', url: `/api/actions/${resend.id}/resolve`, headers: { 'idempotency-key': randomUUID() }, body,
  }, response);
  assert.deepEqual([result.outcome, result.reason], ['failed', 'TARGET_CHANGED']);
  assert.deepEqual((await smsOf(card.appointmentId)).map(({ status, reason }) => `${status}:${reason}`), ['cancelled:phone_changed']);
});

// 이틀쯤 뒤 서울 12:00(UTC 03:00): 사후 문자 밤 규칙(21:00~08:00)에 걸리지 않게 CI가 도는 시각과 상관없이 낮으로 고정한다.
const daytimeLater = new Date((Math.floor(Date.now() / 86_400_000) + 2) * 86_400_000 + 3 * 3_600_000);

for (const [index, [name, change]] of CHANGES.entries()) test(`${name} 뒤에는 발송 워커가 그 회차 사후 문자를 보내지 않는다(손대지 않은 다른 예약 문자는 보낸다)`, async () => {
  const [cancelled, control] = [await approved({ phone: `0100000${index}860` }), await approved({ phone: `0100000${index}861` })];
  assert.equal((await change(cancelled)).body.success, true);
  const sent = [];
  const deliver = async ({ id }) => { sent.push(id); return { status: 'sent', providerId: `synthetic-${id}` }; };
  const later = () => daytimeLater;
  for (const testRecipient of [`0100000${index}860`, `0100000${index}861`]) await dispatchSmsForShop(systemDb, shop, deliver, { clock: later, testRecipient });
  assert.deepEqual(sent, (await smsOf(control.appointmentId)).map(({ id }) => id));
  assert.deepEqual((await smsOf(cancelled.appointmentId)).map(({ status, reason }) => `${status}:${reason}`), ['cancelled:deduction_cancelled']);
});

test('반대 거래를 넣은 뒤 사후 문자 취소가 실패하면 전체가 롤백된다', async () => {
  const card = await approved({ phone: '01000000870' });
  await admin.query("CREATE FUNCTION crm.f02a_synthetic_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic sms failure'; END $$");
  await admin.query(`CREATE TRIGGER f02a_synthetic_fail BEFORE UPDATE ON crm.sms_messages FOR EACH ROW
    WHEN (NEW.cancel_reason = 'deduction_cancelled' AND NEW.appointment_id = '${card.appointmentId}') EXECUTE FUNCTION crm.f02a_synthetic_fail()`);
  try {
    assert.equal((await cancel(card.debitId)).status, 500);
  } finally {
    await admin.query('DROP TRIGGER f02a_synthetic_fail ON crm.sms_messages');
    await admin.query('DROP FUNCTION crm.f02a_synthetic_fail()');
  }
  assert.equal((await admin.query('SELECT 1 FROM crm.wallet_entry WHERE reverses_entry_id = $1', [card.debitId])).rowCount, 0);
  assert.deepEqual((await smsOf(card.appointmentId)).map(({ status }) => status), ['queued']);
  const { rows } = await admin.query("SELECT 1 FROM crm.action_logs WHERE trace_id = $1 AND event_type = 'deduct_cancel'", [card.cardId]);
  assert.equal(rows.length, 0);
  assert.equal((await cancel(card.debitId)).status, 201, '롤백됐으니 다시 취소할 수 있다');
});

for (const [index, [name, change]] of CHANGES.entries()) test(`워커 선점이 먼저이고 그사이 ${name} → 통신사 거절(429)로 대기에 돌아온 문자는 다음 선점에서 보내지 않고 취소된다`, async () => {
  const card = await approved({ phone: `0100000${index}880` });
  const [message] = await smsOf(card.appointmentId);
  const later = daytimeLater;
  let response;
  await dispatchSmsForShop(systemDb, shop, async ({ id }) => {
    assert.equal(id, message.id);
    response = await change(card); // 발송 중(sending)에 차감취소·고치기·지움이 커밋된다
    return { status: 'not_accepted' };
  }, { clock: () => later, testRecipient: `0100000${index}880` });
  assert.equal(response.body.success, true, JSON.stringify(response.body));
  assert.deepEqual(response.body.data.warnings, [{ code: 'POST_VISIT_SEND_UNCONFIRMED', relatedIds: [message.id] }]);
  assert.equal((await smsOf(card.appointmentId))[0].status, 'queued', '거절이라 재시도 대기로 돌아왔다');

  const sent = [];
  await dispatchSmsForShop(systemDb, shop, async ({ id }) => { sent.push(id); return { status: 'sent', providerId: 'synthetic' }; },
    { clock: () => new Date(later.getTime() + 2 * 60_000), testRecipient: `0100000${index}880` });
  assert.deepEqual(sent, []);
  assert.equal((await smsOf(card.appointmentId))[0].status, 'cancelled');
});

for (const [index, [name, change]] of EDITS.entries()) test(`D-151 ${name}: 밤에 미뤄 둔 대기 사후 문자를 취소하고 원장에게 알린다. 행동 기록은 그 사건 뒤에 잇는다`, async () => {
  const card = await approved({ phone: `0100000${index}840` });
  const { rows: [queued] } = await admin.query(
    "UPDATE crm.sms_messages SET scheduled_at = now() + interval '9 hours' WHERE appointment_id = $1 AND status = 'queued' RETURNING id", [card.appointmentId]);
  const res = await change(card);
  assert.deepEqual(res.body.data?.warnings, [{ code: 'POST_VISIT_CANCELLED', relatedIds: [queued.id] }], JSON.stringify(res.body));
  assert.deepEqual(await smsOf(card.appointmentId), [{ id: queued.id, status: 'cancelled', reason: 'deduction_cancelled' }]);
  const { rows } = await admin.query('SELECT id, causation_id, event_type FROM crm.action_logs WHERE trace_id = $1 ORDER BY recorded_at, id', [card.cardId]);
  const cause = rows.find(({ id }) => id === rows.at(-1).causation_id)?.event_type;
  assert.deepEqual([rows.at(-1).event_type, cause], ['post_visit_cancel', name === '지움' ? 'wallet.entry_voided' : 'wallet.entry_edited']);
  assert.equal((await admin.query("SELECT 1 FROM crm.action_logs WHERE trace_id = $1 AND event_type = 'deduct_cancel'", [card.cardId])).rowCount, 0);
});

test('D-156 메모만 고치기: 이력만 남기고 사후 문자는 그대로 나간다. 경고가 없고 24시간 차감취소도 된다. 그 뒤 금액을 고치면 막힌다', async () => {
  const [memoOnly, thenValue] = [await approved({ phone: '01000009840' }), await approved({ phone: '01000009841' })];
  for (const card of [memoOnly, thenValue]) {
    const res = await patch(card, { memo: '합성 메모' });
    assert.deepEqual([res.body.data?.warnings, res.body.data?.walletEntry.cancellableUntil !== null], [[], true], JSON.stringify(res.body));
    assert.deepEqual((await smsOf(card.appointmentId)).map(({ status }) => status), ['queued']);
    assert.equal((await admin.query('SELECT value_changed FROM crm.wallet_entry_revision WHERE entry_id = $1', [card.debitId])).rows[0].value_changed, false);
  }
  // 발송기(bv_system)도 메모만 고친 이력은 세지 않는다 — 문자가 나간다.
  await dispatchSmsForShop(systemDb, shop, async ({ id }) => ({ status: 'sent', providerId: `synthetic-${id}` }), { clock: () => daytimeLater, testRecipient: '01000009840' });
  const [sent] = await smsOf(memoOnly.appointmentId);
  assert.equal(sent.status, 'sent');
  const cancelled = await cancel(memoOnly.debitId, { body: { version: 2 } });
  assert.deepEqual([cancelled.status, cancelled.body.data?.warnings], [201, [{ code: 'POST_VISIT_ALREADY_SENT', relatedIds: [sent.id] }]], JSON.stringify(cancelled.body));

  // 메모만 고친 이력이 있어도, 금액을 고치면 그때부터 사후 문자를 취소하고 차감취소를 막는다.
  const valued = await call('PATCH', `/api/customers/${thenValue.customerId}/wallet/entries/${thenValue.debitId}`, { body: { version: 2, value: 25000 } });
  assert.deepEqual([valued.body.data?.warnings.map(({ code }) => code), valued.body.data?.walletEntry.cancellableUntil], [['POST_VISIT_CANCELLED'], null], JSON.stringify(valued.body));
  assert.equal(errorCode(await cancel(thenValue.debitId, { body: { version: 3 } })), 'DEDUCT_EDITED');
});
