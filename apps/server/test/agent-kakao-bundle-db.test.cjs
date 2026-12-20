require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');

// A3 ④ 카카오 묶음(I-10, AC-AGT-5). 매장·표시 이름·글은 합성이고 모델은 가짜다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const T0 = new Date(Date.now() - 10 * 60_000);
const at = (sec) => new Date(T0.getTime() + sec * 1000);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 카톡 매장')", [shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

/** 번호 없는 카카오 1:1 말풍선. */
const bubble = (sec, text, label = '합성맘') => db.withShop(shop, (client) => client.query(`
  INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, direction, capture_path, is_saved_contact, sender_label, dedupe_hmac)
  VALUES ($1, $2, 'kakao', $3, $4, 'inbound', 'notification', false, $5, $6) RETURNING id`,
[shop, randomUUID(), at(sec), text, label, randomBytes(32)]).then((r) => r.rows[0].id));
const K01 = [[0, '안녕하세요'], [5, '혹시'], [14, '이번 주 금요일 4시'], [20, '페이스 케어 되나요?']];
const inquiry = { key: 'a1', kind: 'inquiry', summary: '금요일 4시 페이스 케어 문의', nameHint: null, whenText: '이번 주 금요일 4시', date: null,
  time: null, durationMin: null, menuHint: '페이스 케어', target: null, refersTo: null, agreement: 'requested' };
function fakeLlm() {
  const requests = [];
  return { requests, complete: async (request) => {
    requests.push(request);
    return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [inquiry] }), model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null };
  } };
}
const run = (llm, sec) => new JudgeWorker(db, llm, writeCards, () => at(sec)).runShop(shop);
const rows = (ids) => admin.query('SELECT id, status, bundle_id, filter_reason FROM crm.inbound_contact WHERE id = ANY($1)', [ids])
  .then((r) => ids.map((id) => r.rows.find((x) => x.id === id)));
const cards = () => admin.query("SELECT kind, contact_id, contact_ids FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending'", [shop]).then((r) => r.rows);

describe('카카오 묶음', () => {
  it('K-01: 20초 동안 말풍선 넷 → 마지막 뒤 30초 전에는 판정 안 함, 지나면 판정 한 번·카드 한 장에 넷이 다 붙는다', async () => {
    const ids = [];
    for (const [sec, text] of K01) ids.push(await bubble(sec, text));
    const llm = fakeLlm();
    assert.equal((await run(llm, 49)).picked, 0, '아직 열린 묶음');
    assert.deepEqual((await rows(ids)).map((r) => r.bundle_id), [null, null, null, null]);

    const summary = await run(llm, 50);
    assert.deepEqual([summary.picked, summary.judged, llm.requests.length], [1, 1, 1]);
    assert.match(JSON.stringify(llm.requests[0]), /안녕하세요\\n혹시\\n이번 주 금요일 4시\\n페이스 케어 되나요\?/);
    const after = await rows(ids);
    assert.deepEqual(after.map((r) => [r.status, r.bundle_id]), ids.map(() => ['structured', ids[0]]));
    const [card] = await cards();
    assert.deepEqual([card.kind, card.contact_id, card.contact_ids], ['inquiry', ids[0], ids]);
    const { rows: [lead] } = await admin.query("SELECT structured->'contextIds' AS ids FROM crm.inbound_contact WHERE id = $1", [ids[0]]);
    assert.deepEqual(lead.ids.slice(0, 4), ids, '판정 근거에 말풍선 넷');

    assert.equal((await run(llm, 120)).picked, 0, '다시 돌려도(재시작) 판정이 겹치지 않는다');
    assert.equal(llm.requests.length, 1);
  });

  it('묶음이 닫힌 뒤 온 말풍선은 새 묶음으로 따로 판정하고, 다른 방은 섞지 않는다', async () => {
    const first = [await bubble(0, '예약 문의요'), await bubble(10, '내일 되나요')];
    const other = await bubble(5, '예약 하고 싶어요', '합성이모');
    const late = await bubble(200, '아 그리고 모레도 돼요?');
    const llm = fakeLlm();
    const summary = await run(llm, 300);
    assert.deepEqual([summary.picked, summary.judged], [3, 3]);
    const got = await rows([...first, other, late]);
    assert.deepEqual(got.map((r) => r.bundle_id), [first[0], first[0], other, late]);
  });

  it('묶은 글에 예약 단서가 없으면 모델 없이 말풍선 모두 닫는다', async () => {
    const ids = [await bubble(0, '고모 나야'), await bubble(3, '김장하러 와라')];
    const llm = fakeLlm();
    await run(llm, 60);
    assert.equal(llm.requests.length, 0);
    assert.deepEqual((await rows(ids)).map((r) => [r.status, r.filter_reason]), ids.map(() => ['ignored', 'kakao_no_booking_clue']));
  });

  it('공백 말풍선만 있는 묶음은 판정 요청을 만들지 않고 말풍선 모두 닫는다 — 오류로 멈추지 않는다(#324 리뷰)', async () => {
    const ids = [await bubble(0, '  '), await bubble(4, '\n')];
    const llm = fakeLlm();
    const summary = await run(llm, 60);
    assert.deepEqual([summary.closed, summary.retried, llm.requests.length], [1, 0, 0]);
    assert.deepEqual((await rows(ids)).map((r) => [r.status, r.filter_reason]), ids.map(() => ['ignored', 'keyword_gate_no_llm']));
  });
});
