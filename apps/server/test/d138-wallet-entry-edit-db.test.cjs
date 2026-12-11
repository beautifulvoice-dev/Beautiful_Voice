// D-138 지갑 거래 고치기·지움 표시(M6-R16) — 실제 PostgreSQL + Nest 앱. 합성 데이터만(절대 규칙 8).
// 금액·메모·같은 부호 종류만 고친다. 지움은 행을 남기고 잔액·목록에서 뺀다. 변경 전후는 event_log wallet_revision 줄(영구)에 남는다(053).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CompletionResolveService } = require('../dist/actions/completion-resolve.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { DatabaseService } = require('../dist/database.service.js');
const { cancelPreVisit } = require('../dist/sms/cancel-pre-visit.js');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');
const { signCookie } = require('../dist/owner-session.js');
const { WalletController } = require('../dist/wallet/wallet.controller.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const wallet = new WalletService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const [owner, otherOwner, menu] = [randomUUID(), randomUUID(), randomUUID()];
const secret = 'ef'.repeat(32);
const authEnv = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: secret,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(authEnv).map((key) => [key, process.env[key]]));
const cookieOf = (user, shopId) => 'bv_session=' + signCookie(Buffer.from(secret, 'hex'), 'owner-session', `${user}:${shopId}`, 600);
const resolver = new CompletionResolveService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()), wallet,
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
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'D138 shop'), ($2, 'D138 other shop')", shops);
  // 원장 연락 번호가 비면 사후 문자를 만들지 않는다(M7-R14).
  await admin.query("UPDATE crm.shop SET owner_contact_phone = '01000000000' WHERE id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_price) VALUES ($1, $2, 'Synthetic menu', 30000)", [menu, shop]);
  await admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_amount,body}', to_jsonb('{오늘 차감 금액} / {지갑 잔액}'::text)) WHERE id = $1", [shop]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shop, owner, otherShop, otherOwner]);
  class TestModule {}
  Module({ controllers: [WalletController], providers: [DatabaseService, WalletService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  try {
    await app?.close();
    await database.onModuleDestroy();
    const tables = ['sms_messages', 'event_log', 'action_cards', 'wallet_entry', 'customer_pass', 'appointment',
      'customer', 'menu', 'idempotency_key', 'shop_member'];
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

async function call(method, path, { cookie = cookieOf(owner, shop), body, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json(), replayed: res.headers.get('idempotent-replayed') };
}
const patch = (customerId, entryId, body, opts) => call('PATCH', `/api/customers/${customerId}/wallet/entries/${entryId}`, { body, ...opts });
const cancel = (entryId, version) => call('POST', `/api/wallet-entries/${entryId}/cancellations`, { body: { version } });
const listed = async (customerId) => (await call('GET', `/api/customers/${customerId}/wallet/entries?unitType=amount`)).body.data.walletEntries;
// 고치기는 늘 공통 응답, 차감취소는 Accept를 안 보내 옛 모양({code, …})이다 — 둘 다 읽는다.
const failure = (res, error = res.body.error ?? res.body) => [res.status, error.code, error.details.fields?.map((f) => `${f.field}:${f.code}`).join()];
const inShop = (run) => database.withShop(shop, run);
const manual = (customerId, label, value) => inShop((tx) => wallet.recordManual(tx, shop, { customerId, unitType: 'amount', label, value }));
const revisions = async (entryId) => (await admin.query(
  `SELECT (detail->>'seq')::integer AS seq, result_code AS kind, detail->'before' AS before, detail->'after' AS after,
          (detail->>'actor_id')::uuid AS actor_id FROM crm.event_log
    WHERE event_type = 'wallet_revision' AND target_id = $1 ORDER BY 1`, [entryId])).rows;
const logs = async (traceId) => (await admin.query(`SELECT event_type, result_code, actor, channel, target_kind, target_id, before_ref, after_ref
  FROM crm.event_log WHERE trace_id = $1 AND event_type LIKE 'wallet.%' ORDER BY recorded_at, id`, [traceId])).rows;

let customerCount = 0;
async function customer() {
  const id = randomUUID();
  customerCount += 1;
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, 'Synthetic', $3, 'web_manual')",
    [id, shop, `010000009${String(customerCount).padStart(2, '0')}`]);
  return id;
}

const approve = (cardId, cardVersion = 1) => resolver.resolve(database, shop, cardId, {
  method: 'POST', url: `/api/actions/${cardId}/resolve`, headers: { 'idempotency-key': randomUUID() },
  body: { action: 'approve', completionStep: 'all', customerVersion: 1, cardVersion },
}, { status() {}, setHeader() {} });

/** 선불 50,000원 고객의 완료 카드를 승인한 차감(30,000원)과 대기 사후 문자. */
async function completionDeduct() {
  const [customerId, appointmentId, cardId] = [await customer(), randomUUID(), randomUUID()];
  await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, menu_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, now() - interval '56 min', 60, 'web_manual')`, [appointmentId, shop, customerId, menu]);
  await manual(customerId, 'payment', 50000);
  await admin.query(`INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, initial_deduction)
    VALUES ($1, $2, $3, $4, 1, now(), $5)`, [cardId, shop, customerId, appointmentId, { instrument: 'prepaid', quantity: 30000 }]);
  await approve(cardId);
  const { rows: [debit] } = await admin.query("SELECT id FROM crm.wallet_entry WHERE appointment_id = $1 AND label = 'deduct'", [appointmentId]);
  return { customerId, appointmentId, cardId, debitId: debit.id };
}

test('금액·메모·같은 부호 종류를 고치면 잔액이 새 합계, revision 1행, 버전 +1 — 바뀐 값이 없으면 그대로 200', async () => {
  const customerId = await customer();
  const entry = await manual(customerId, 'payment', 50000);
  const res = await patch(customerId, entry.id, { version: 1, value: 30000, label: 'refund', memo: ' 합성 정정 ' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { walletEntry, balanceAfter, warnings } = res.body.data;
  assert.deepEqual([res.body.success, walletEntry.label, walletEntry.signedDelta, walletEntry.memo, walletEntry.version, balanceAfter, warnings],
    [true, 'refund', 30000, '합성 정정', 2, 30000, []]);
  assert.ok(!('customerId' in walletEntry) && !('balanceAfter' in walletEntry));
  assert.deepEqual(await revisions(entry.id), [{
    seq: 1, kind: 'edit', actor_id: owner,
    before: { label: 'payment', signedDelta: 50000, memo: null, version: 1 },
    after: { label: 'refund', signedDelta: 30000, memo: '합성 정정', version: 2 },
  }]);
  const ref = (version) => ({ kind: 'wallet_entry', id: entry.id, version });
  assert.deepEqual(await logs(entry.id), [{
    event_type: 'wallet.entry_edited', result_code: 'edited', actor: 'owner', channel: 'web_manual',
    target_kind: 'wallet_entry', target_id: entry.id, before_ref: ref(1), after_ref: ref(2),
  }]);

  const same = await patch(customerId, entry.id, { version: 2, value: 30000, label: 'refund' });
  assert.deepEqual([same.status, same.body.data.walletEntry.version, same.body.data.balanceAfter], [200, 2, 30000]);
  assert.equal((await revisions(entry.id)).length, 1, '바뀐 값이 없으면 남기지 않는다');
});

test('부호가 바뀌는 종류·예약에 딸린 거래의 종류·장부에서 옮김의 종류는 422, 장부에서 옮김 금액은 부호를 유지한다', async () => {
  const card = await completionDeduct();
  const payment = (await listed(card.customerId)).find((e) => e.label === 'payment');
  const opening = await inShop((tx) => wallet.recordOpeningBalance(tx, shop, { customerId: card.customerId, item: { unitType: 'amount' }, value: -7000 }));
  for (const [id, label] of [[payment.id, 'deduct'], [card.debitId, 'payment_cancel'], [opening.id, 'payment_cancel']]) {
    assert.deepEqual(failure(await patch(card.customerId, id, { version: 1, label })), [422, 'VALIDATION_FAILED', 'label:NOT_ALLOWED'], label);
  }
  const res = await patch(card.customerId, opening.id, { version: 1, value: 9000 });
  assert.deepEqual([res.body.data.walletEntry.signedDelta, res.body.data.balanceAfter], [-9000, 50000 - 30000 - 9000]);
  assert.equal((await revisions(payment.id)).length, 0);
});

test('지움: 잔액과 목록에서 빠지고 삭제 칸·revision이 채워진다. 지운 거래는 다시 고칠 수 없다(404)', async () => {
  const customerId = await customer();
  const [kept, wrong] = [await manual(customerId, 'payment', 50000), await manual(customerId, 'deduct', 20000)];
  const res = await patch(customerId, wrong.id, { version: 1, voided: true });
  assert.deepEqual([res.status, res.body.data.balanceAfter, res.body.data.walletEntry.version], [200, 50000, 2]);
  assert.deepEqual((await listed(customerId)).map((e) => e.id), [kept.id]);
  const { rows: [row] } = await admin.query(
    'SELECT deleted_at IS NOT NULL AS deleted, deleted_by, before_delete_snapshot_json AS snapshot FROM crm.wallet_entry WHERE id = $1', [wrong.id]);
  assert.deepEqual([row.deleted, row.deleted_by, row.snapshot.signed_delta, row.snapshot.version], [true, owner, -20000, 1]);
  const [revision] = await revisions(wrong.id);
  assert.deepEqual([revision.kind, revision.before.signedDelta, revision.after.voided], ['void', -20000, true]);
  assert.deepEqual((await logs(wrong.id)).map((l) => l.event_type), ['wallet.entry_voided']);
  assert.deepEqual(failure(await patch(customerId, wrong.id, { version: 2, memo: '합성' })).slice(0, 2), [404, 'NOT_FOUND']);
  // 앱 역할은 지운 행을 되살리지 못한다(039 app_update_live_only) — 0행.
  assert.equal((await inShop((tx) => tx.query('UPDATE crm.wallet_entry SET deleted_at = NULL WHERE id = $1', [wrong.id]))).rowCount, 0);
});

test('낡은 버전은 409, 같은 멱등키는 같은 응답, 다른 매장·다른 고객의 거래는 404, 본문 오류는 422', async () => {
  const [customerId, stranger] = [await customer(), await customer()];
  const entry = await manual(customerId, 'payment', 1000);
  const stale = await patch(customerId, entry.id, { version: 5, value: 2000 });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.details], [409, 'VERSION_CONFLICT', { currentVersion: 1 }]);
  for (const res of [
    await patch(stranger, entry.id, { version: 1, value: 2000 }),
    await patch(customerId, entry.id, { version: 1, value: 2000 }, { cookie: cookieOf(otherOwner, otherShop) }),
    await patch(customerId, randomUUID(), { version: 1, value: 2000 }),
  ]) assert.deepEqual(failure(res).slice(0, 2), [404, 'NOT_FOUND']);
  assert.deepEqual(failure(await patch(customerId, entry.id, { version: 1, voided: true, value: 1 })), [422, 'VALIDATION_FAILED', 'value:MUST_BE_EMPTY']);

  const key = randomUUID();
  const first = await patch(customerId, entry.id, { version: 1, value: 2000 }, { key });
  const replay = await patch(customerId, entry.id, { version: 1, value: 2000 }, { key });
  assert.deepEqual([first.status, replay.status, replay.replayed, replay.body], [200, 200, 'true', first.body]);
  assert.equal((await revisions(entry.id)).length, 1);
});

test('고친 완료 차감: 이미 나간 사후 문자 경고, 카드 trace에 기록, 차감취소는 409 DEDUCT_EDITED. 지운 완료 차감은 404', async () => {
  const edited = await completionDeduct();
  const { rows: [sms] } = await admin.query(
    "UPDATE crm.sms_messages SET status = 'sent', claimed_at = now() WHERE appointment_id = $1 RETURNING id", [edited.appointmentId]);
  const res = await patch(edited.customerId, edited.debitId, { version: 1, value: 25000 });
  assert.deepEqual([res.body.data.balanceAfter, res.body.data.walletEntry.cancellableUntil, res.body.data.warnings],
    [25000, null, [{ code: 'POST_VISIT_ALREADY_SENT', relatedIds: [sms.id] }]]);
  assert.equal((await listed(edited.customerId)).find((e) => e.id === edited.debitId).cancellableUntil, null);
  assert.deepEqual((await logs(edited.cardId)).map((l) => [l.event_type, l.target_id]), [['wallet.entry_edited', edited.debitId]]);
  assert.deepEqual(failure(await cancel(edited.debitId, 2)).slice(0, 2), [409, 'DEDUCT_EDITED']);

  const voided = await completionDeduct();
  assert.equal((await patch(voided.customerId, voided.debitId, { version: 1, voided: true })).status, 200);
  assert.deepEqual(failure(await cancel(voided.debitId, 2)).slice(0, 2), [404, 'NOT_FOUND']);
  // 유일 인덱스는 지운 행을 빼지만, 처리된 카드라 같은 예약·회차를 다시 차감할 수 없다.
  const { rows: [{ version: cardVersion }] } = await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [voided.cardId]);
  await assert.rejects(approve(voided.cardId, cardVersion), { code: 'INVALID_TRANSITION' });
  assert.equal((await admin.query("SELECT 1 FROM crm.wallet_entry WHERE appointment_id = $1 AND deleted_at IS NULL", [voided.appointmentId])).rowCount, 0);
});

test('차감취소 거래와 이미 취소된 차감은 고치기·지움을 막는다(D-149)', async () => {
  const card = await completionDeduct();
  const cancelled = (await cancel(card.debitId, 1)).body;
  for (const [id, body] of [[card.debitId, { version: 1, value: 1000 }], [cancelled.id, { version: 1, voided: true }]]) {
    assert.deepEqual(failure(await patch(card.customerId, id, body)), [422, 'VALIDATION_FAILED', 'entryId:NOT_ALLOWED']);
  }
});

test('AI 실행기 역할은 거래를 고치지도, 변경 내역을 쓰지도 읽지도 못한다', async () => {
  const customerId = await customer();
  const entry = await manual(customerId, 'payment', 1000);
  // CI에는 AI 실행기 접속 주소가 없어 s4-wallet 테스트처럼 관리자 연결에서 역할을 바꿔 쓴다.
  for (const sql of [
    "UPDATE crm.wallet_entry SET memo = 'x' WHERE id = $1",
    'UPDATE crm.wallet_entry SET deleted_at = now() WHERE id = $1',
    `INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, expires_at, detail)
     SELECT shop_id, gen_random_uuid(), 'wallet_revision', 'edit', 'owner', 'wallet_entry', id, NULL,
            jsonb_build_object('seq', 1, 'before', '{}'::jsonb, 'after', '{}'::jsonb, 'actor_id', id) FROM crm.wallet_entry WHERE id = $1`,
    "SELECT 1 FROM crm.event_log WHERE event_type = 'wallet_revision' AND target_id = $1",
  ]) {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE bv_ai_executor');
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
      await assert.rejects(admin.query(sql, [entry.id]), { code: '42501' }, sql);
    } finally {
      await admin.query('ROLLBACK');
    }
  }
  // 앱 역할도 고객·단위는 못 바꾼다(지우고 새로).
  await assert.rejects(inShop((tx) => tx.query("UPDATE crm.wallet_entry SET unit_type = 'sessions' WHERE id = $1", [entry.id])), { code: '42501' });
});

test('053: 지갑 고친 내역은 같은 매장의 거래만 가리킨다 — 다른 매장 거래·없는 id는 23503 (옛 복합 FK 대신)', async () => {
  const customerId = await customer();
  const entry = await manual(customerId, 'payment', 1000);
  const revision = (shopId, targetId) => database.withShop(shopId, (tx) => tx.query(
    `INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, expires_at, detail)
     VALUES ($1, gen_random_uuid(), 'wallet_revision', 'edit', 'owner', 'wallet_entry', $2::uuid, NULL,
             jsonb_build_object('seq', 1, 'before', '{}'::jsonb, 'after', '{}'::jsonb, 'actor_id', $2::text))`, [shopId, targetId]));
  await assert.rejects(revision(otherShop, entry.id), { code: '23503' }, '다른 매장 거래');
  await assert.rejects(revision(shop, randomUUID()), { code: '23503' }, '없는 거래');
});

test('053: 지갑 내역 권한 경계 — 발송기는 값(detail)을 못 읽고 영구 줄을 못 지우며, 앱·운영은 고치거나 지울 수 없다', async () => {
  const customerId = await customer();
  const entry = await manual(customerId, 'payment', 1000);
  await patch(customerId, entry.id, { version: 1, value: 2000 });
  const asRole = async (role, sql, params) => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
      return await admin.query(sql, params);
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const where = "FROM crm.event_log WHERE event_type = 'wallet_revision' AND target_id = $1";
  assert.equal((await asRole('bv_system', `SELECT value_changed ${where}`, [entry.id])).rows[0].value_changed, true);
  await assert.rejects(asRole('bv_system', `SELECT detail ${where}`, [entry.id]), { code: '42501' });
  const deleted = await asRole('bv_system', `DELETE ${where}`, [entry.id]).catch((error) => error);
  assert.ok(deleted.code === '42501' || deleted.rowCount === 0, '발송기는 영구 줄을 지우지 못한다');
  for (const role of ['bv_app', 'bv_ops']) {
    await assert.rejects(asRole(role, `UPDATE crm.event_log SET result_code = 'void' WHERE event_type = 'wallet_revision' AND target_id = $1`, [entry.id]), { code: '42501' }, role);
    await assert.rejects(asRole(role, `DELETE ${where}`, [entry.id]), { code: '42501' }, role);
  }
});
