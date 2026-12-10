require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const dismissal = require('../dist/actions/completion-dismiss.service.js');
const { listCompletionActions } = require('../dist/actions/completion-read.service.js');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { dismissPendingCompletion } = require('../dist/completion/appointment-card.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { DatabaseService } = require('../dist/database.service.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

// 합성 데이터만 사용한다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const menu = randomUUID();

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'S10 shop'), ($2, 'S10 other shop')", shops);
  await admin.query("UPDATE crm.shop_settings SET owner_contact_phone = '01000000000' WHERE shop_id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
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

async function fixture() {
  const customerId = randomUUID();
  const appointmentId = randomUUID();
  const cardId = randomUUID();
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, 'Synthetic', 'web_manual')", [customerId, shop]);
  await admin.query(`INSERT INTO crm.appointment_m1 (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - interval '56 min', 60, 'web_manual')`, [appointmentId, shop, customerId, menu]);
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shop, customerId, appointmentId, { instrument: 'skipped', quantity: 0 }]);
  return { customerId, appointmentId, cardId };
}

async function call(action, cardId, body, { key = randomUUID(), ownerShop = shop, headers } = {}) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const result = await dismissal[action](database, ownerShop, cardId, {
    method: 'POST', url: `/api/actions/${cardId}/${action}`, headers: headers ?? { 'idempotency-key': key }, body,
  }, response);
  return { result, response };
}

const soft = (cardVersion) => ({ mode: 'soft', cardVersion });

/** 3초를 기다리지 않도록 기한을 과거로 옮긴다. 트리거(버전 증가)를 끄고 시간 칸만 바꾼다. */
async function expire(cardId) {
  await admin.query('BEGIN');
  await admin.query("SET LOCAL session_replication_role = 'replica'");
  await admin.query("UPDATE crm.action_cards SET undo_until = now() - interval '1 second' WHERE id = $1", [cardId]);
  await admin.query('COMMIT');
}

async function finalizeAsSystem(shopId = shop) {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE bv_system');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const count = await dismissal.finalizeExpiredDismissals(client, shopId);
    await client.query('COMMIT');
    return count;
  } finally {
    await client.end();
  }
}

async function card(cardId) {
  const { rows: [row] } = await admin.query(`SELECT status, dismiss_reason, version, undo_until IS NOT NULL AS has_undo,
    (SELECT array_agg(result_code ORDER BY recorded_at) FROM crm.action_logs l WHERE l.trace_id = c.id AND l.event_type = 'completion_dismiss') AS logs
    FROM crm.action_cards c WHERE id = $1`, [cardId]);
  return row;
}

const list = (query) => database.withShopSnapshot(shop, (client) => listCompletionActions(client, shop, query));

test('치우면 3초 기한과 새 버전을 돌려주고, 같은 키는 재생되며, 기한 안 실행 취소는 대기로 돌린다', async () => {
  const { cardId } = await fixture();
  const key = randomUUID();
  const first = await call('dismiss', cardId, soft(1), { key });
  const again = await call('dismiss', cardId, soft(1), { key });
  assert.deepEqual(again.result, first.result);
  assert.equal(again.response.headers['Idempotent-Replayed'], 'true');
  assert.equal(first.result.status, 'dismissing');
  assert.equal(first.result.cardVersion, 2);
  const window = Date.parse(first.result.undoUntil) - Date.now();
  assert.ok(window > 1000 && window <= 3100, `undoUntil ${first.result.undoUntil}`);
  assert.ok(!(await list({})).items.some(({ id }) => id === cardId), '치우는 중 카드는 대기 목록에서 빠진다');

  const { result } = await call('undismiss', cardId, { cardVersion: 2 });
  assert.deepEqual(result, { status: 'pending', cardVersion: 3 });
  assert.deepEqual(await card(cardId), { status: 'pending', dismiss_reason: null, version: 3, has_undo: false, logs: ['started', 'undone'] });
});

test('치우는 중 카드는 단건 승인할 수 없다', async () => {
  const { cardId } = await fixture();
  await call('dismiss', cardId, soft(1));
  const resolver = new CompletionResolveService(new AppointmentM1Service(), new CustomerService(), wallet, { queuePostVisit: async () => ({}) });
  await assert.rejects(database.withShop(shop, (client) => resolver.approve(client, shop, cardId,
    { action: 'approve', completionStep: 'all', cardVersion: 2, customerVersion: 1 })), { status: 409, code: 'INVALID_TRANSITION' });
});

test('기한이 지나면 확정 전이든 후든 실행 취소는 UNDO_EXPIRED, 다른 변경이 끼면 VERSION_CONFLICT', async () => {
  const { cardId } = await fixture();
  await call('dismiss', cardId, soft(1));
  await expire(cardId);
  await assert.rejects(call('undismiss', cardId, { cardVersion: 2 }), { status: 409, code: 'UNDO_EXPIRED', message: '이미 치웠어요' });
  assert.ok((await finalizeAsSystem()) >= 1);
  assert.deepEqual(await card(cardId), { status: 'dismissed', dismiss_reason: 'user', version: 3, has_undo: true, logs: ['started', 'finalized'] });
  await assert.rejects(call('undismiss', cardId, { cardVersion: 2 }), { status: 409, code: 'UNDO_EXPIRED' });
  await assert.rejects(call('undismiss', cardId, { cardVersion: 1 }), { status: 409, code: 'VERSION_CONFLICT' });
});

test('시스템 확정은 기한 전 카드를 건드리지 않고, 전이 가드는 대기에서 바로 dismissed(user)로 가는 것을 막는다', async () => {
  const { cardId } = await fixture();
  await call('dismiss', cardId, soft(1));
  await finalizeAsSystem();
  assert.equal((await card(cardId)).status, 'dismissing');
  const other = await fixture();
  await assert.rejects(database.withShop(shop, (client) => client.query(`UPDATE crm.action_cards
    SET status = 'dismissed', dismiss_reason = 'user', resolved_at = now() WHERE id = $1`, [other.cardId])), { code: '23514' });
});

test('보류 목록은 기한 지난 치우기와 확정된 보류를 최신순으로 보여 주고 커서는 목록마다 따로다', async () => {
  const a = await fixture();
  const b = await fixture();
  await call('dismiss', a.cardId, soft(1));
  await expire(a.cardId);
  await finalizeAsSystem();
  await call('dismiss', b.cardId, soft(1));
  await expire(b.cardId);
  const page = await list({ status: 'dismissed', limit: '1' });
  assert.equal(page.items[0].id, b.cardId);
  assert.equal(page.items[0].cardVersion, 2, '확정 전은 치우기 응답의 버전');
  assert.deepEqual([page.items[0].status, page.items[0].dismissReason], ['dismissed', 'user']);
  const next = await list({ status: 'dismissed', limit: '100', cursor: page.nextCursor });
  assert.deepEqual(next.items.filter(({ id }) => id === a.cardId).map(({ cardVersion }) => cardVersion), [3]);
  const pending = await list({ limit: '1' });
  if (pending.nextCursor) await assert.rejects(list({ status: 'dismissed', cursor: pending.nextCursor }), { status: 400, code: 'INVALID_CURSOR' });
  await assert.rejects(list({ status: 'dismissed', cursor: page.nextCursor.replace(/.$/, '') + '!' }), { status: 400, code: 'INVALID_CURSOR' });
});

test('다시 열기는 보류 목록 버전으로 대기로 돌리고 최신 지갑으로 차감안을 다시 계산한다', async () => {
  const { cardId, customerId } = await fixture();
  await call('dismiss', cardId, soft(1));
  await expire(cardId);
  await database.withShop(shop, (tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'amount', label: 'payment', value: 50000 }));
  const { result } = await call('reopen', cardId, { cardVersion: 2 });
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.deduction, { instrument: 'prepaid', quantity: 30000, rank: 2 });
  assert.equal(result.cardVersion, 4);
  assert.deepEqual(await card(cardId), { status: 'pending', dismiss_reason: null, version: 4, has_undo: false, logs: ['started', 'finalized', 'reopened'] });
  await assert.rejects(call('reopen', cardId, { cardVersion: 4 }), { status: 409, code: 'INVALID_TRANSITION', details: { reason: 'NOT_DISMISSED' } });
});

test('예약이 이미 끝났으면 다시 열기를 거부하고, 예약이 바뀌면 치우는 중 카드도 해제한다', async () => {
  const done = await fixture();
  await call('dismiss', done.cardId, soft(1));
  await expire(done.cardId);
  await finalizeAsSystem();
  await admin.query("UPDATE crm.appointment_m1 SET status = 'completed' WHERE id = $1", [done.appointmentId]);
  await assert.rejects(call('reopen', done.cardId, { cardVersion: 3 }),
    { status: 409, code: 'INVALID_TRANSITION', details: { reason: 'APPOINTMENT_NOT_SCHEDULED' } });

  const moved = await fixture();
  await call('dismiss', moved.cardId, soft(1));
  await database.withShop(shop, (client) => dismissPendingCompletion(client, shop, moved.cardId, 'rescheduled'));
  assert.deepEqual(await card(moved.cardId), { status: 'dismissed', dismiss_reason: 'rescheduled', version: 3, has_undo: false, logs: ['started'] });
});

test('다른 매장 카드는 없는 카드와 같은 404, 키 없음은 400, 모르는 필드는 422', async () => {
  const { cardId } = await fixture();
  await assert.rejects(call('dismiss', cardId, soft(1), { ownerShop: otherShop }), { status: 404, code: 'NOT_FOUND' });
  await assert.rejects(call('dismiss', randomUUID(), soft(1)), { status: 404, code: 'NOT_FOUND' });
  await assert.rejects(call('dismiss', cardId, soft(1), { headers: {} }), { status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
  await assert.rejects(call('dismiss', cardId, { mode: 'hard', cardVersion: 1 }), { status: 422, code: 'VALIDATION_FAILED' });
  await assert.rejects(call('undismiss', cardId, { cardVersion: 1, extra: true }), { status: 422, code: 'VALIDATION_FAILED' });
  assert.equal((await card(cardId)).status, 'pending');
});

test('3초가 지난 뒤 예약을 옮겨도 워커 확정 순서와 관계없이 원장 보류를 유지한다', async () => {
  const appointments = new AppointmentM1Service();
  for (const workerFirst of [false, true]) {
    const { cardId, appointmentId } = await fixture();
    await call('dismiss', cardId, soft(1));
    await expire(cardId);
    if (workerFirst) await finalizeAsSystem();
    await database.withShop(shop, (client) => appointments.update(client, shop, appointmentId,
      { version: 1, startAt: new Date(Date.now() + 60 * 60_000).toISOString() }));
    if (!workerFirst) {
      assert.ok((await list({ status: 'dismissed' })).items.some(({ id, dismissReason }) => id === cardId && dismissReason === 'user'));
      await finalizeAsSystem();
    }
    assert.deepEqual(await card(cardId), { status: 'dismissed', dismiss_reason: 'user', version: 3, has_undo: true, logs: ['started', 'finalized'] });
  }
});
