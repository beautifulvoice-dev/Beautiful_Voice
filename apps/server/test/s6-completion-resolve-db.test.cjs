require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { DatabaseService } = require('../dist/database.service.js');
const { ActionTraceController } = require('../dist/common/action-trace.controller.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const menu = randomUUID();
const service = (queuePostVisit = queueApprovedPostVisit) =>
  new CompletionResolveService(new AppointmentM1Service(), new CustomerService(), wallet, { cancelPreVisit, queuePostVisit });

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S6 shop'), ($2, 'S6 other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_amount', '{오늘 차감 금액} / {지갑 잔액}')", [shop]);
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

async function state({ cardId, appointmentId }) {
  const { rows: [row] } = await admin.query(`SELECT a.status AS appointment, c.status AS card,
    (SELECT count(*)::integer FROM crm.wallet_entry w WHERE w.appointment_id = a.id AND w.label = 'deduct') AS debit,
    (SELECT count(*)::integer FROM crm.sms_messages s WHERE s.action_card_id = c.id) AS sms,
    (SELECT count(*)::integer FROM crm.action_logs l WHERE l.trace_id = c.id AND l.event_type = 'completion_approval') AS logs
    FROM crm.appointment_m1 a, crm.action_cards c WHERE a.id = $1 AND c.id = $2`, [appointmentId, cardId]);
  return row;
}

test('승인·지갑·아웃박스가 한 번만 커밋되고 동시 요청은 최초 200 결과를 재생한다', async () => {
  const card = await fixture('01000000010');
  const key = randomUUID();
  const responses = await Promise.all([approve(card, {}, key), approve(card, {}, key)]);
  assert.deepEqual(responses[0].result, responses[1].result);
  assert.ok(responses.every(({ response }) => response.statusCode === 200));
  assert.equal(responses.filter(({ response }) => response.headers['Idempotent-Replayed'] === 'true').length, 1);
  assert.equal(responses[0].result.message.status, 'queued');
  assert.equal(responses[0].result.deduction.prepaidBalance, 20000);
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 1, logs: 1 });
});

test('M7-R14: 원장 연락 번호가 없으면 완료·차감은 진행하고 사후 문자는 만들지 않는다', async (t) => {
  await admin.query('UPDATE crm.shop_settings SET owner_contact_phone = NULL WHERE shop_id = $1', [shop]);
  t.after(() => admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = $1", [shop]));
  const card = await fixture('01000000024');
  const { result } = await approve(card);
  assert.equal(result.outcome, 'resolved');
  assert.deepEqual([result.message.status, result.message.reason], ['skipped', 'missing_owner_phone']);
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 0, logs: 1 });
  const { rows: [log] } = await admin.query(
    "SELECT result_code, reason_code FROM crm.action_logs WHERE trace_id = $1 AND event_type = 'post_visit_queue'", [card.cardId]);
  assert.deepEqual(log, { result_code: 'skipped', reason_code: 'missing_owner_phone' }, '건너뛴 이유가 기록에 남는다');
  // 손님 번호도 비면 연락처 채우기 카드(D-121)는 그대로 생긴다.
  const both = await approve(await fixture());
  assert.equal(both.result.message.reason, 'missing_phone');
  assert.ok(both.result.message.followUpCardId);
});

test('전화번호가 없으면 차감 확정 수치와 원본 ID가 담긴 보완 카드가 커밋된다', async () => {
  const card = await fixture();
  const { result } = await approve(card);
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.message.reason, 'missing_phone');
  const { rows: [follow] } = await admin.query('SELECT kind, source_action_card_id, confirmed_deduction FROM crm.action_cards WHERE id = $1',
    [result.message.followUpCardId]);
  assert.deepEqual(follow, { kind: 'sms_follow_up', source_action_card_id: card.cardId,
    confirmed_deduction: { kind: 'amount', amount: 30000, walletBalance: 20000 } });
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 0, logs: 1 });
});

test('같은 매장 번호 충돌은 선택 카드 한 장을 재사용하며 예약·차감 상태를 그대로 둔다', async () => {
  const card = await fixture();
  const phone = '01000000011';
  const sameShop = await customer(phone);
  await customer(phone, otherShop);
  const first = await approve(card, { customerPhone: phone });
  const second = await approve(card, { customerPhone: phone });
  assert.deepEqual(first.result, second.result);
  assert.equal(first.result.outcome, 'needs_input');
  const differentPhone = '01000000013';
  await customer(differentPhone);
  await assert.rejects(approve(card, { customerPhone: differentPhone }), { status: 409, code: 'INVALID_TRANSITION' });
  const { rows } = await admin.query(`SELECT conflicting_customer_id FROM crm.action_cards WHERE source_action_card_id = $1`, [card.cardId]);
  assert.deepEqual(rows, [{ conflicting_customer_id: sameShop }]);
  assert.deepEqual(await state(card), { appointment: 'scheduled', card: 'pending', debit: 0, sms: 0, logs: 0 });
});

test('저장된 최초 차감안과 달라지면 409, 새로 확인한 차감안은 승인한다', async () => {
  const card = await fixture(null, 20000);
  await assert.rejects(approve(card), { status: 409, code: 'COMPLETION_PREVIEW_REQUIRED' });
  assert.deepEqual(await state(card), { appointment: 'scheduled', card: 'pending', debit: 0, sms: 0, logs: 0 });
  const { result } = await approve(card, { expectedDeduction: { instrument: 'prepaid', quantity: 30000 } });
  assert.equal(result.deduction.quantity, 30000);
});

test('자동 차감이 선택 필요로 바뀌면 쓰기 없이 409 재확인, 없는 횟수권을 지정하면 422로 거절한다', async () => {
  const card = await fixture();
  const [otherMenu, passId] = [randomUUID(), randomUUID()];
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic other menu', 10000)", [otherMenu, shop]);
  // 다른 메뉴의 비대표 횟수권만 남으면 matchCompletion이 선택 필요(needsChoice)를 돌려준다.
  await admin.query(`INSERT INTO crm.customer_pass (id, shop_id, customer_id, name, menu_id, menu_name_snapshot)
    VALUES ($1, $2, $3, 'Synthetic other pass', $4, 'Synthetic other menu')`,
    [passId, shop, card.customerId, otherMenu]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, pass_id, unit_type, label, signed_delta)
    VALUES ($1, $2, $3, 'sessions', 'payment', 3)`, [shop, card.customerId, passId]);
  const untouched = { appointment: 'scheduled', card: 'pending', debit: 0, sms: 0, logs: 0 };

  await assert.rejects(approve(card), { status: 409, code: 'COMPLETION_PREVIEW_REQUIRED', details: { reason: 'INSTRUMENT_CHANGED' } });
  assert.deepEqual(await state(card), untouched);
  await assert.rejects(approve(card, { walletOverride: { instrument: 'pass', passId: randomUUID(), sessions: 1 } }), { status: 422 });
  assert.deepEqual(await state(card), untouched);

  const { result } = await approve(card, { walletOverride: { instrument: 'pass', passId, sessions: 1 } });
  assert.deepEqual([result.outcome, result.deduction.instrument, result.deduction.remainingSessions], ['resolved', 'pass', 2]);
});

test('원장이 고른 횟수권은 잔여보다 많이 차감해 음수로 기록하고 음수 {남은 횟수}로 사후 문자를 쌓는다', async () => {
  const card = await fixture('01000000021');
  const passId = randomUUID();
  await admin.query(`INSERT INTO crm.customer_pass (id, shop_id, customer_id, name, menu_id, menu_name_snapshot)
    VALUES ($1, $2, $3, 'Synthetic pass', $4, 'Synthetic menu')`, [passId, shop, card.customerId, menu]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, pass_id, unit_type, label, signed_delta)
    VALUES ($1, $2, $3, 'sessions', 'payment', 3)`, [shop, card.customerId, passId]);
  await admin.query("INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES ($1, 'post_session', '{횟수권 이름} / {남은 횟수}')", [shop]);

  const { result } = await approve(card, { walletOverride: { instrument: 'pass', passId, sessions: 4 } });
  assert.deepEqual([result.outcome, result.deduction.instrument, result.deduction.remainingSessions, result.message.status],
    ['resolved', 'pass', -1, 'queued']);
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 1, logs: 1 });
  const { rows: [sms] } = await admin.query('SELECT rendered_body FROM crm.sms_messages WHERE action_card_id = $1', [card.cardId]);
  assert.equal(sms.rendered_body, 'Synthetic pass / -1회\n문의 010-0000-0000');
});

test('번호 없는 고객도 음수 잔여로 차감하고 음수 remainingSessions가 담긴 보완 카드를 저장한다', async () => {
  const card = await fixture();
  const passId = randomUUID();
  await admin.query(`INSERT INTO crm.customer_pass (id, shop_id, customer_id, name, menu_id, menu_name_snapshot)
    VALUES ($1, $2, $3, 'Synthetic pass', $4, 'Synthetic menu')`, [passId, shop, card.customerId, menu]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id, customer_id, pass_id, unit_type, label, signed_delta)
    VALUES ($1, $2, $3, 'sessions', 'payment', 1)`, [shop, card.customerId, passId]);

  const { result } = await approve(card, { walletOverride: { instrument: 'pass', passId, sessions: 3 } });
  assert.deepEqual([result.outcome, result.deduction.remainingSessions, result.message.reason], ['resolved', -2, 'missing_phone']);
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 0, logs: 1 });
  const { rows: [follow] } = await admin.query('SELECT kind, confirmed_deduction FROM crm.action_cards WHERE id = $1',
    [result.message.followUpCardId]);
  assert.deepEqual(follow, { kind: 'sms_follow_up',
    confirmed_deduction: { kind: 'sessions', sessions: 3, remainingSessions: -2, passName: 'Synthetic pass', walletBalance: 50000 } });
});

test('메모만 수정해서 예약 버전이 올라가면 기존 카드로 승인한다', async () => {
  const card = await fixture('01000000014');
  await database.withShop(shop, (tx) => new AppointmentM1Service().update(tx, shop, card.appointmentId, {
    version: 1, memo: 'Synthetic memo',
  }));
  const { result } = await approve(card);
  assert.equal(result.outcome, 'resolved');
  assert.deepEqual(await state(card), { appointment: 'completed', card: 'resolved', debit: 1, sms: 1, logs: 1 });
});

test('교차 매장과 구버전은 쓰기를 막고, 예약 변경은 200 failed와 행동 로그를 한 번 저장한다', async () => {
  const card = await fixture();
  await assert.rejects(approve(card, {}, randomUUID(), otherShop), { status: 404, code: 'NOT_FOUND' });
  for (const extra of [{ cardVersion: 2 }, { customerVersion: 2 }]) {
    await assert.rejects(approve(card, extra), { status: 409, code: 'VERSION_CONFLICT' });
  }
  await admin.query("UPDATE crm.appointment_m1 SET start_at = start_at + interval '1 us' WHERE id = $1", [card.appointmentId]);
  const key = randomUUID();
  const first = await approve(card, {}, key);
  assert.deepEqual(first.result, { outcome: 'failed', reason: 'TARGET_CHANGED', cardStatus: 'failed', cardVersion: 2 });
  assert.equal(first.response.statusCode, 200);
  assert.deepEqual((await approve(card, {}, key)).result, first.result);
  assert.deepEqual(await state(card), { appointment: 'scheduled', card: 'failed', debit: 0, sms: 0, logs: 1 });
});

async function preVisit({ customerId, appointmentId }, claimed) {
  const { rows: [row] } = await admin.query(`INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, operation_key, kind,
      rendered_body, status, scheduled_at, appointment_start_at, recipient_phone, byte_length, message_type, claimed_at)
    VALUES ($1, $2, $3, $4, 'pre_visit_auto', 'Synthetic reminder', 'scheduled', now(), now(), '01000000012', 18, 'SMS', $5)
    RETURNING id`, [shop, customerId, appointmentId, `pre_visit_${randomUUID()}`, claimed ? new Date() : null]);
  return row.id;
}

const smsStatus = (id) => admin.query('SELECT status FROM crm.sms_messages WHERE id = $1', [id]).then(({ rows }) => rows[0].status);

test('실제 큐 INSERT 뒤 오류가 나면 예약·카드·원장·문자·사전 문자 취소·멱등키가 롤백된다', async () => {
  const card = await fixture('01000000012');
  const waiting = await preVisit(card, false);
  const claimed = await preVisit(card, true);
  const key = randomUUID();
  const failing = service(async (...args) => {
    assert.equal((await queueApprovedPostVisit(...args)).outcome, 'queued');
    await args[0].query('SELECT 1 / 0');
  });
  await assert.rejects(approve(card, {}, key, shop, failing), { code: '22012' });
  assert.deepEqual(await state(card), { appointment: 'scheduled', card: 'pending', debit: 0, sms: 0, logs: 0 });
  assert.equal(await smsStatus(waiting), 'scheduled');
  assert.equal((await approve(card, {}, key)).result.message.status, 'queued');
  // 발송 전 대기만 취소하고, 발송을 위해 확보된 건은 그대로 둔다.
  assert.equal(await smsStatus(waiting), 'cancelled');
  assert.equal(await smsStatus(claimed), 'scheduled');
});

test('운영 도구만 자기 조회 범위에서 승인과 사후 문자 큐의 인과 관계를 읽는다', async (t) => {
  const card = await fixture('01000000019');
  await approve(card);
  const savedToken = process.env.BV_OPS_LOG_TOKEN;
  const savedUrl = process.env.DATABASE_SUPERVISION_URL;
  const token = randomUUID();
  process.env.BV_OPS_LOG_TOKEN = token;
  process.env.DATABASE_SUPERVISION_URL = 'fixture';
  t.after(() => {
    if (savedToken === undefined) delete process.env.BV_OPS_LOG_TOKEN;
    else process.env.BV_OPS_LOG_TOKEN = savedToken;
    if (savedUrl === undefined) delete process.env.DATABASE_SUPERVISION_URL;
    else process.env.DATABASE_SUPERVISION_URL = savedUrl;
  });
  const controller = new ActionTraceController({
    async withSupervisor(run) {
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE bv_ops');
        const result = await run(admin);
        await admin.query('COMMIT');
        return result;
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    },
  });
  const req = { headers: { authorization: 'Bearer ' + token } };
  await assert.rejects(controller.trace({ headers: {} }, 'trace', shop, card.cardId), { status: 401 });
  await assert.rejects(controller.trace(req, 'trace', randomUUID(), card.cardId), { status: 404 });
  const { events } = await controller.trace(req, 'trace', shop, card.cardId);
  assert.deepEqual(events.map((event) => event.event_type), ['completion_approval', 'post_visit_queue']);
  assert.equal(events[1].causation_id, events[0].event_id);
  const { rows } = await admin.query(`
    SELECT result_code FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2 AND event_type = 'ops.log_query'`,
  [shop, card.cardId]);
  assert.deepEqual(rows, [{ result_code: 'found' }]);
});
