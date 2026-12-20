require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { createHomeCard, listHomeCards } = require('../dist/actions/home-cards.js');
const { expireCards } = require('../dist/agent/card-expirer.js');
const { JudgeScheduler } = require('../dist/agent/judge-scheduler.js');

// A6 카드 만료. 매장·손님·번호는 합성.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const customer = randomUUID();
const HOUR = 3_600_000;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 만료 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 손님', '01055590001', 'web_manual')", [customer, shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'appointment', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

const contact = async () => (await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
  VALUES ($1, $2, 'sms', now(), '합성 문자') RETURNING id`, [shop, randomUUID()])).rows[0].id;
const booking = () => ({ kind: 'booking_registration', summary: '합성 예약 요청', receivedAt: new Date().toISOString(), customerName: null,
  customerPhone: '01055590002', startAt: new Date(Date.now() + 48 * HOUR).toISOString(), durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null });
const card = async (expiresInHours, contactId = null) => {
  const { id } = await db.withShop(shop, (tx) => createHomeCard(tx, shop, { contactId, payload: booking() }));
  await admin.query("UPDATE crm.action_cards SET expires_at = now() + make_interval(secs => $2) WHERE id = $1", [id, expiresInHours * 3600]);
  return id;
};
const state = (id) => admin.query('SELECT status, dismiss_reason FROM crm.action_cards WHERE id = $1', [id]).then((r) => r.rows[0]);
const outcome = (id) => admin.query('SELECT outcome, card_kind, contact_id FROM crm.card_outcomes WHERE card_id = $1', [id]).then((r) => r.rows[0]);
const events = (id) => admin.query("SELECT event_type, trace_id FROM crm.event_log WHERE shop_id = $1 AND target_id = $2", [shop, id]).then((r) => r.rows);

describe('카드 만료', () => {
  it('만료 시각이 지난 대기 카드만 닫고(dismissed·expired) 결과·사건을 남긴다. 다시 돌려도 한 번', async () => {
    const from = await contact();
    const expired = await card(-1, from);
    const alive = await card(2);
    assert.equal(await expireCards(db, shop), 1);
    assert.deepEqual(await state(expired), { status: 'dismissed', dismiss_reason: 'expired' });
    assert.deepEqual(await state(alive), { status: 'pending', dismiss_reason: null });
    assert.deepEqual(await outcome(expired), { outcome: 'expired', card_kind: 'booking', contact_id: from });
    const { rows: [{ trace_id: fromTrace }] } = await admin.query('SELECT trace_id FROM crm.inbound_contact WHERE id = $1', [from]);
    assert.deepEqual((await events(expired)).map((e) => [e.event_type, e.trace_id]), [['card.expired', fromTrace]], '받은 연락의 trace에 붙는다(A10)');
    assert.equal(await expireCards(db, shop), 0);
  });

  it('#326 리뷰: 그 매장에 판정 중인 연락이 있으면 일괄 만료를 미루고, 판정이 끝난 뒤 첫 차례에 닫는다', async () => {
    const expired = await card(-1);
    const judging = await contact();
    // 다른 작업자가 이 글을 판정하는 중(임대가 살아 있음) — 대기 카드를 고치려는 후속 연락일 수 있다.
    await admin.query("UPDATE crm.inbound_contact SET lease_until = now() + interval '2 minutes' WHERE id = $1", [judging]);
    assert.equal(await expireCards(db, shop), 0);
    assert.deepEqual(await state(expired), { status: 'pending', dismiss_reason: null });
    // 판정이 끝나면(임대가 풀림) 다음 차례에 닫는다.
    await admin.query('UPDATE crm.inbound_contact SET lease_until = NULL WHERE id = $1', [judging]);
    assert.equal(await expireCards(db, shop), 1);
    assert.deepEqual(await state(expired), { status: 'dismissed', dismiss_reason: 'expired' });
  });

  it('판정을 꺼 둔 서버에서도 스케줄러가 만료만 돌린다(#326 리뷰)', async (t) => {
    if (!process.env.DATABASE_SYSTEM_URL?.trim()) return t.skip('DATABASE_SYSTEM_URL 없음');
    const saved = process.env.BV_AGENT_JUDGE_ENABLED;
    process.env.BV_AGENT_JUDGE_ENABLED = 'false';
    const scheduler = new JudgeScheduler(db);
    try {
      const expired = await card(-1);
      scheduler.onApplicationBootstrap();
      await scheduler.tick(); // 첫 틱이 돌고 있으면 건너뛰므로 끝날 때까지 기다린다
      for (let i = 0; i < 50 && (await state(expired)).status === 'pending'; i += 1) await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await state(expired), { status: 'dismissed', dismiss_reason: 'expired' });
    } finally {
      scheduler.onModuleDestroy();
      if (saved === undefined) delete process.env.BV_AGENT_JUDGE_ENABLED; else process.env.BV_AGENT_JUDGE_ENABLED = saved;
    }
  });

  it('손 입력 카드(연락 없음)도 닫히고, 결과의 사건은 카드 ID로 묶인다', async () => {
    const id = await card(-3);
    await expireCards(db, shop);
    assert.deepEqual([(await outcome(id)).contact_id, (await events(id))[0].trace_id], [null, id]);
  });

  it('변경 카드는 card_kind booking_change로 남는다', async () => {
    const appointment = randomUUID();
    await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
      VALUES ($1, $2, $3, now() + interval '3 days', 60, 'web_manual')`, [appointment, shop, customer]);
    const { rows: [{ id }] } = await admin.query(`INSERT INTO crm.action_cards (shop_id, customer_id, kind, payload, expires_at, priority_rank, available_at, target_appointment_id, target_seen_version)
      VALUES ($1, $2, 'booking_change', jsonb_build_object('kind', 'booking_change', 'summary', '합성 변경 요청', 'receivedAt', now()), now() - interval '1 minute', 0, now(), $3, 1) RETURNING id`, [shop, customer, appointment]);
    await expireCards(db, shop);
    assert.equal((await outcome(id)).card_kind, 'booking_change');
  });

  it('목록은 전에도 만료 카드를 숨겼고, 닫은 뒤에도 보이지 않는다', async () => {
    await card(-1);
    const shown = await card(5);
    await expireCards(db, shop);
    const list = await db.withShop(shop, (client) => listHomeCards(client, shop, null, 50));
    assert.deepEqual(list.map((c) => c.id), [shown]);
  });
});
