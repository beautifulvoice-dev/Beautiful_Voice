require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');
const { compareNames } = require('../dist/actions/name-check.js');

// #105 이름 확인(DEC-219, AC-AGT-16·17). 번호는 명단 고객과 같은데 폰 연락처 이름이 다르다. 매장·이름·번호·글은 합성.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shop = randomUUID();
const customer = randomUUID();
const PHONE = '01055580001';
const DAY = 86_400_000;
const NOW = new Date();
const startAt = new Date(Math.ceil((Date.now() + 5 * DAY) / 3_600_000) * 3_600_000).toISOString();

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 이름 확인 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성가람', $3, 'web_manual')", [customer, shop, PHONE]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
});

async function cardFrom(label, channel = 'sms') {
  // 카카오 말풍선은 조용한 시간이 지나 묶음이 닫혀야 판정한다(#324) — 한 시간 전에 받은 말풍선으로 둔다.
  const occurredAt = channel === 'kakao' ? new Date(NOW.getTime() - 3_600_000) : NOW;
  await db.withShop(shop, (client) => client.query(`
    INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text, direction, capture_path, is_saved_contact, dedupe_hmac, sender_label)
    VALUES ($1, $2, $3, $4, $5, '합성 예약 문의 글', 'inbound', 'notification', true, $6, $7)`, [shop, randomUUID(), channel, occurredAt, PHONE, randomBytes(32), label]));
  const action = { key: 'a1', kind: 'booking_create', summary: '예약 요청', nameHint: null, whenText: null, date: null, time: null,
    durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested' };
  await new JudgeWorker(db, { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action] }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) }, writeCards, () => NOW).runShop(shop);
  const { rows: [card] } = await admin.query("SELECT id FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [shop]);
  // 시각은 카드에 직접 넣는다(이 테스트는 이름만 본다).
  await admin.query("UPDATE crm.action_cards SET payload = payload || jsonb_build_object('startAt', $2::text) WHERE id = $1", [card.id, startAt]);
  return (await db.withShop(shop, (client) => listHomeCards(client, shop, null, 20))).find((c) => c.id === card.id);
}
const accept = (card, body = {}) => {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/actions/${card.id}/accept`, headers: { 'idempotency-key': randomUUID() },
    body: { cardVersion: card.cardVersion, changes: {}, acceptSurface: 'app', clearedBlanks: ['menu'], ...body }, ownerSurface: 'app' };
  return service.accept(db, shop, card.id, request, response);
};
async function rejects(promise, status, code) {
  const error = await promise.then(() => null, (e) => e);
  assert.ok(error, 'should reject');
  assert.deepEqual([error.status, error.code], [status, code]);
  return error;
}
const customerName = () => admin.query('SELECT name FROM crm.customer WHERE id = $1', [customer]).then((r) => r.rows[0].name);

describe('이름 확인(#105)', () => {
  it('비교 규칙: 띄어쓰기·꾸밈말을 품으면 같은 이름, 숫자만이면 안 견줌', () => {
    assert.equal(compareNames('합성가람', '합성가람 26년 12월 블로거'), null);
    assert.equal(compareNames('합성가람', '합성 가람'), null);
    assert.equal(compareNames('합성가람', '01055580001'), null);
    assert.deepEqual(compareNames('합성가람', ' 합성누리 '), { rosterName: '합성가람', contactName: '합성누리' });
    // 한 글자는 품는 것으로 치지 않는다 — "김"이 "김철수"를 품어 통과하지 않게(#341 리뷰).
    assert.deepEqual(compareNames('합', '합성누리'), { rosterName: '합', contactName: '합성누리' });
    assert.deepEqual(compareNames('합성누리', '합'), { rosterName: '합성누리', contactName: '합' });
    assert.equal(compareNames('합', ' 합 '), null);
  });

  it('AC-AGT-16: 연락처 이름이 다르면 카드에 표시, 바로 수락 안 됨, 고르기 전 수락은 422 NAME_UNCONFIRMED', async () => {
    await admin.query("UPDATE crm.customer SET name = '합성가람' WHERE id = $1", [customer]);
    const card = await cardFrom('합성누리 블로거');
    assert.deepEqual(card.nameMismatch, { rosterName: '합성가람', contactName: '합성누리 블로거' });
    assert.equal(card.quickAcceptable, false);
    const notClean = await rejects(accept(card, { acceptSurface: 'notification' }), 409, 'CARD_NOT_CLEAN');
    assert.ok(notClean.details.reasons.includes('NAME_CHECK'));
    const error = await rejects(accept(card), 422, 'NAME_UNCONFIRMED');
    assert.deepEqual(error.details, { rosterName: '합성가람', contactName: '합성누리 블로거' });
    const { rowCount } = await admin.query('SELECT 1 FROM crm.appointment WHERE shop_id = $1', [shop]);
    assert.equal(rowCount, 0, '거절되면 예약 없음');
  });

  it('AC-AGT-17: 연락처 이름을 고르면 고객 이름이 바뀌고 예약이 들어간다', async () => {
    await admin.query("UPDATE crm.customer SET name = '합성가람' WHERE id = $1", [customer]);
    const card = await cardFrom('합성누리');
    const done = await accept(card, { nameCheck: { choice: 'rename', name: '합성누리' } });
    assert.equal(done.customerId, customer);
    assert.equal(await customerName(), '합성누리');
    // 변경 기록(AC-AGT-17): 원장이 카드 흐름에서 그 고객을 고쳤다 — 전후 판만, 이름 값은 없다. 이어서 수락 사건.
    const { rows } = await admin.query(`
      SELECT e.event_type, e.result_code, e.actor, e.target_kind, e.target_id::text, e.before_ref, e.after_ref, e.reason_code,
             e.causation_id = r.id AS chained, e.trace_id = c.trace_id AS on_contact_trace
        FROM crm.event_log e JOIN crm.action_cards k ON k.id = $2 JOIN crm.inbound_contact c ON c.id = k.contact_id
        LEFT JOIN crm.event_log r ON r.id = e.causation_id
       WHERE e.shop_id = $1 AND e.event_type = 'customer.renamed'`, [shop, card.id]);
    assert.equal(rows.length, 1);
    const [log] = rows;
    assert.deepEqual([log.result_code, log.actor, log.target_kind, log.target_id, log.reason_code, log.on_contact_trace],
      ['renamed', 'owner', 'customer', customer, 'name_check', true]);
    assert.equal(log.after_ref.version, log.before_ref.version + 1);
    assert.doesNotMatch(JSON.stringify(log), /합성/, '이름은 기록에 없다');
    const { rows: [next] } = await admin.query(`
      SELECT n.event_type FROM crm.event_log n JOIN crm.event_log r ON r.id = n.causation_id
       WHERE n.shop_id = $1 AND r.event_type = 'customer.renamed'`, [shop]);
    assert.equal(next.event_type, 'card.accepted');
  });

  it('명단 이름 그대로를 고르면 이름은 그대로이고, 같은 연락처 이름은 다시 묻지 않는다. 이름 확인 없는 카드에 답을 보내면 422', async () => {
    await admin.query("UPDATE crm.customer SET name = '합성가람' WHERE id = $1", [customer]);
    const first = await cardFrom('가람이 별명');
    await accept(first, { nameCheck: { choice: 'keep' } });
    assert.equal(await customerName(), '합성가람');
    const { rowCount: logged } = await admin.query("SELECT 1 FROM crm.event_log WHERE shop_id = $1 AND event_type = 'customer.renamed'", [shop]);
    assert.equal(logged, 0, '그대로 두면 변경 기록 없음');
    const again = await cardFrom('가람이 별명');
    assert.equal(again.nameMismatch, null);
    await rejects(accept(again, { nameCheck: { choice: 'keep' } }), 422, 'VALIDATION_FAILED');
  });

  it('카카오 대화명은 견주지 않는다', async () => {
    await admin.query("UPDATE crm.customer SET name = '합성가람' WHERE id = $1", [customer]);
    const card = await cardFrom('완전다른대화명', 'kakao');
    assert.equal(card.nameMismatch, null);
  });
});
