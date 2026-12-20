require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client, Pool } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');
const { PurgeWorker } = require('../dist/retention/purge-worker.js');
const { recordFlowEvent } = require('../dist/common/action-log.js');
const { recordCardOutcome } = require('../dist/common/card-outcome.js');
const { readTrace } = require('../dist/trace/trace-reader.js');

// A10 받음 → 판정 → 카드 → 결과·말소가 trace_id·causation_id로 한 줄(AC-LOG-1), 기록에 개인정보 표식 0(AC-LOG-3). 합성만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const systemPool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
const purgeDb = {
  withShop: (shopId, run) => db.withShop(shopId, run),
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
const shop = randomUUID();
const NAME = '표식이름합성';
const PHONE = '01055598765';
const BODY = '표식본문XQZ 토요일 2시 수분관리 될까요';
const NOW = new Date();

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 기록 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, $2, $3, 'web_manual')", [shop, NAME, PHONE]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    await systemPool.end();
    for (const t of ['event_log', 'action_cards', 'inbound_contact', 'customer']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const t of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
});

// 수집 API(A2)가 하는 일을 흉내 낸다: 연락을 넣고 그 trace_id로 contact.received를 남긴다.
async function receive() {
  return db.withShop(shop, async (client) => {
    const { rows: [c] } = await client.query(`
      INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text, direction, capture_path, is_saved_contact, dedupe_hmac, sender_label)
      VALUES ($1, $2, 'sms', $3, $4, $5, 'inbound', 'notification', false, $6, $7) RETURNING id, trace_id`,
    [shop, randomUUID(), NOW, PHONE, BODY, randomBytes(32), NAME]);
    await recordFlowEvent(client, shop, c.trace_id, { eventType: 'contact.received', resultCode: 'stored' },
      { actor: 'system', channel: 'sms', contactId: c.id, target: { kind: 'contact', id: c.id } });
    return { id: c.id, traceId: c.trace_id };
  });
}
const judge = (actions) => new JudgeWorker(db, { complete: async (request) => ({
  text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: actions.length ? 'open' : 'none', actions }),
  model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) }, writeCards, () => NOW).runShop(shop);
const booking = { key: 'a1', kind: 'booking_create', summary: '예약 요청', nameHint: null, whenText: '토요일 2시', date: null, time: null,
  durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested' };
const line = (traceId) => db.withShop(shop, (client) => readTrace(client, shop, traceId));

describe('기록 잇기(A10)', () => {
  it('AC-LOG-1: 문자 한 통이 판정을 지나 카드가 되고 치워지면 받음부터 치움까지 한 줄이다', async () => {
    const contact = await receive();
    await judge([booking]);
    const { rows: [card] } = await admin.query('SELECT id FROM crm.action_cards WHERE shop_id = $1', [shop]);
    await db.withShop(shop, (client) => recordCardOutcome(client, shop, { cardId: card.id, cardKind: 'booking', actor: 'owner', contactId: contact.id, channel: 'sms', outcome: 'dismissed' }));
    const { events, broken } = await line(contact.traceId);
    assert.equal(broken, false);
    assert.deepEqual(events.map((e) => `${e.eventType}:${e.resultCode}`), ['contact.received:stored', 'judgment.completed:card', 'card.created:created', 'card.dismissed:dismissed']);
  });

  it('예약과 무관한 글은 받음 → 판정 → 72시간 뒤 말소까지 한 줄이다', async () => {
    const contact = await receive();
    await judge([]);
    const purged = await new PurgeWorker(purgeDb, () => new Date(NOW.getTime() + 73 * 3_600_000)).runOnce();
    assert.equal(purged.erased, 1);
    const { events, broken } = await line(contact.traceId);
    assert.equal(broken, false);
    assert.deepEqual(events.map((e) => e.eventType), ['contact.received', 'judgment.completed', 'contact.erased']);
    assert.equal(events.at(-1).reasonCode, 'retention.judged_72h');
  });

  it('AC-LOG-3: 이름·번호·본문 표식이 기록 어느 칸에도 없다', async () => {
    await receive();
    await judge([booking]);
    const { rows } = await admin.query('SELECT to_jsonb(e)::text AS t FROM crm.event_log e WHERE shop_id = $1', [shop]);
    assert.ok(rows.length >= 3);
    for (const marker of [NAME, PHONE, '표식본문', PHONE.slice(-4)]) {
      assert.equal(rows.filter((r) => r.t.includes(marker)).length, 0, marker);
    }
  });
});
