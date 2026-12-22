require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client, Pool } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { PurgeWorker } = require('../dist/retention/purge-worker.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');

// A9 말소 시계(명세 2.7절). 합성 매장·번호·글만. 시계는 고정 시각을 넘겨 준다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
// 말소 작업자 역할(bv_system). CI에는 DATABASE_SYSTEM_URL이 없어 다른 시스템 작업 테스트처럼 역할을 바꿔 쓴다.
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
const HOUR = 3_600_000;
const T0 = new Date();

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 말소 매장')", [shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    await systemPool.end();
    for (const t of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const t of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
});

async function contact({ status = 'received', judgedAt = null, purgeDueAt = null, channel = 'sms', text = '합성 본문 표식', receivedAt = T0 } = {}) {
  const id = (await admin.query(`
    INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, received_at, counterpart_phone, raw_text, direction, capture_path,
      is_saved_contact, dedupe_hmac, sender_label, status, judged_at, purge_due_at)
    VALUES ($1, $2, $3, $4, $4, '01055500000', $5, 'inbound', 'notification', false, $6, '합성 이름', $7, $8, $9) RETURNING id`,
  [shop, randomUUID(), channel, receivedAt, text, randomBytes(32), status, judgedAt, purgeDueAt])).rows[0].id;
  return id;
}
const row = (id) => admin.query('SELECT raw_text, counterpart_phone, sender_label, structured, erased_at, purge_due_at, status FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);
const run = (at) => new PurgeWorker(purgeDb, () => at).runOnce();

describe('말소 시계(A9)', () => {
  it('AC-PRV-3: 판정으로 닫힌 택배 문자는 71시간째 남고 72시간 뒤 본문·번호·이름이 없다. 다시 돌려도 같다', async () => {
    const judged = new Date(T0.getTime() - 71 * HOUR);
    const id = await contact({ status: 'ignored', judgedAt: judged, purgeDueAt: new Date(judged.getTime() + 72 * HOUR) });
    assert.deepEqual(await run(T0), { erased: 0, protected: 0, failed: 0 });
    assert.equal((await row(id)).raw_text, '합성 본문 표식');
    const later = new Date(judged.getTime() + 72 * HOUR + 1000);
    assert.deepEqual(await run(later), { erased: 1, protected: 0, failed: 0 });
    const r = await row(id);
    assert.deepEqual([r.raw_text, r.counterpart_phone, r.sender_label, r.status], [null, null, null, 'ignored']);
    assert.ok(r.erased_at);
    assert.deepEqual(await run(later), { erased: 0, protected: 0, failed: 0 });
    const { rows: events } = await admin.query("SELECT reason_code FROM crm.event_log WHERE shop_id = $1 AND event_type = 'contact.erased'", [shop]);
    assert.deepEqual(events.map((e) => e.reason_code), ['retention.judged_72h']);
  });

  it('맥락(context)으로 둔 글도 판정 + 72시간 뒤 지운다', async () => {
    const id = await contact({ status: 'context', judgedAt: new Date(T0.getTime() - 73 * HOUR), purgeDueAt: new Date(T0.getTime() - HOUR) });
    assert.equal((await run(T0)).erased, 1);
    assert.equal((await row(id)).raw_text, null);
  });

  it('AC-PRV-4·5: 판정 못 한 글은 첫 수신 + 72시간 뒤 지우고 실패로 센다. 그 전후로 모델을 부르지 않는다', async () => {
    const id = await contact({ receivedAt: new Date(T0.getTime() - 72 * HOUR - 1000) });
    let calls = 0;
    const llm = { complete: async () => { calls += 1; throw new Error('불리면 안 됨'); } };
    const judged = await new JudgeWorker(db, llm, async () => undefined, () => T0).runShop(shop);
    assert.deepEqual([judged.picked, calls], [0, 0]);
    assert.deepEqual(await run(T0), { erased: 1, protected: 0, failed: 0 });
    const r = await row(id);
    assert.deepEqual([r.raw_text, r.status], [null, 'failed']);
    const { rows: [f] } = await admin.query('SELECT filter_reason FROM crm.inbound_contact WHERE id = $1', [id]);
    assert.equal(f.filter_reason, 'judge_failed_expired');
  });

  it('AC-PRV-6: 녹음 없는 부재중 통화 기록은 첫 수신 + 72시간 뒤 번호·이름이 없다', async () => {
    const id = await contact({ channel: 'call', text: null, receivedAt: new Date(T0.getTime() - 73 * HOUR) });
    assert.equal((await run(T0)).erased, 1);
    const r = await row(id);
    assert.deepEqual([r.counterpart_phone, r.sender_label], [null, null]);
  });

  it('AC-PRV-8: 카드에 이어진 연락은 지우지 않고 기한을 비워 다시 집지 않는다(교차 채널로 물려받은 참조 포함)', async () => {
    const dueAt = new Date(T0.getTime() - HOUR);
    const first = await contact({ status: 'structured', judgedAt: new Date(T0.getTime() - 80 * HOUR), purgeDueAt: dueAt });
    const inherited = await contact({ status: 'context', judgedAt: new Date(T0.getTime() - 80 * HOUR), purgeDueAt: dueAt, channel: 'kakao' });
    await admin.query(`INSERT INTO crm.action_cards (shop_id, kind, status, available_at, contact_id, contact_ids, expires_at, payload)
      VALUES ($1, 'inquiry', 'pending', now(), $2, $3, now() + interval '1 day', '{"kind":"inquiry","summary":"합성","receivedAt":"2026-12-17T00:00:00Z"}')`, [shop, first, [first, inherited]]);
    assert.deepEqual(await run(T0), { erased: 0, protected: 2, failed: 0 });
    for (const id of [first, inherited]) {
      const r = await row(id);
      assert.deepEqual([r.raw_text, r.erased_at], ['합성 본문 표식', null]);
    }
    const { rows: [kept] } = await admin.query("SELECT count(*)::int AS n FROM crm.inbound_contact WHERE id = ANY($1) AND purge_due_at = 'infinity'", [[first, inherited]]);
    assert.equal(kept.n, 2, '보호된 연락은 기한 없음(infinity)');
    assert.deepEqual(await run(T0), { erased: 0, protected: 0, failed: 0 });
  });

  it('#338 리뷰: 판정 못 한 채 카드에 이어진 연락도 한 번 보호하면 다시 집지 않는다', async () => {
    const id = await contact({ receivedAt: new Date(T0.getTime() - 80 * HOUR) });
    await admin.query(`INSERT INTO crm.action_cards (shop_id, kind, status, available_at, contact_id, contact_ids, expires_at, payload)
      VALUES ($1, 'inquiry', 'pending', now(), $2, $3, now() + interval '1 day', '{"kind":"inquiry","summary":"합성","receivedAt":"2026-12-17T00:00:00Z"}')`, [shop, id, [id]]);
    assert.deepEqual(await run(T0), { erased: 0, protected: 1, failed: 0 });
    assert.deepEqual(await run(T0), { erased: 0, protected: 0, failed: 0 });
    assert.equal((await row(id)).raw_text, '합성 본문 표식');
  });

  it('#338 리뷰: 한 건이 실패해도 다음 건은 지운다', async () => {
    const broken = await contact({ receivedAt: new Date(T0.getTime() - 90 * HOUR) });
    const fine = await contact({ receivedAt: new Date(T0.getTime() - 80 * HOUR) });
    // 가장 오래된 건(먼저 집힘)의 지우기만 던지게 한다.
    const flaky = { withShop: purgeDb.withShop, withSystem: (task) => purgeDb.withSystem((client) => task({
      query: (sql, params) => (Array.isArray(params) && params[1] === broken ? Promise.reject(new Error('합성 실패')) : client.query(sql, params)),
    })) };
    const { cause, ...counts } = await new PurgeWorker(flaky, () => T0).runOnce();
    assert.deepEqual(counts, { erased: 1, protected: 0, failed: 1 });
    assert.match(cause, /^Error/);
    assert.doesNotMatch(cause, /합성 실패/, '오류 문구는 남기지 않는다');
    assert.equal((await row(fine)).raw_text, null);
    assert.equal((await row(broken)).raw_text, '합성 본문 표식');
    assert.deepEqual(await run(T0), { erased: 1, protected: 0, failed: 0 }, '다음 차례에 다시 본다');
  });

  it('받는 즉시 지우는 사유(단체방)는 판정 시각이 기한이다', async () => {
    const id = await contact({ status: 'ignored', judgedAt: T0, purgeDueAt: T0, channel: 'kakao' });
    assert.equal((await run(T0)).erased, 1);
    assert.equal((await row(id)).raw_text, null);
  });
});
