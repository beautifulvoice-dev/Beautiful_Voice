require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');
const { dismiss, undismiss } = require('../dist/actions/completion-dismiss.service.js');

// A7 홈 카드 치우기 — 이유 저장·결과·3초 실행 취소(AC-CRD-7, ST-M5-15·19, ST-M12-8). 합성 매장·손님·번호만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
let n = 0;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 치우기 매장')", [shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['idempotency_key', 'event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

async function card(kind = 'booking_registration') {
  const { rows: [{ id: contactId }] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, status)
    VALUES ($1, $2, 'sms', now(), '합성 문자', 'structured') RETURNING id`, [shop, randomUUID()]);
  n += 1;
  const common = { summary: '합성 요청', receivedAt: new Date().toISOString(), customerName: '합성 손님', customerPhone: `0105560${String(n).padStart(4, '0')}` };
  const payload = kind === 'inquiry' ? { kind, ...common, askedStartAt: null }
    : { kind, ...common, startAt: new Date(Date.now() + 86_400_000).toISOString(), durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null };
  return (await db.withShop(shop, (tx) => createHomeCard(tx, shop, { contactId, payload }))).id;
}
function call(fn, cardId, body) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/actions/${cardId}/x`, headers: { 'idempotency-key': randomUUID() }, body, ownerSurface: 'web' };
  return fn(db, shop, cardId, request, response);
}
const row = (id) => admin.query(`SELECT status, owner_dismiss_reason, outcome, outcome_actor, outcome_channel FROM crm.action_cards WHERE id = $1`, [id])
  .then((r) => r.rows[0]);

describe('홈 카드 치우기', () => {
  it('등록 카드를 이유와 함께 치우면 치우는 중 + 이유 + 결과 dismissed(원장·문자)', async () => {
    const id = await card();
    const result = await call(dismiss, id, { mode: 'soft', cardVersion: 1, reason: 'already_handled' });
    assert.equal(result.status, 'dismissing');
    assert.deepEqual(await row(id), { status: 'dismissing', owner_dismiss_reason: 'already_handled', outcome: 'dismissed', outcome_actor: 'owner', outcome_channel: 'sms' });
  });

  it('3초 안에 실행 취소하면 대기로 돌아가고 이유·결과가 지워진다', async () => {
    const id = await card('inquiry');
    const { cardVersion } = await call(dismiss, id, { mode: 'soft', cardVersion: 1, reason: 'not_booking' });
    const undone = await call(undismiss, id, { cardVersion });
    assert.equal(undone.status, 'pending');
    assert.deepEqual(await row(id), { status: 'pending', owner_dismiss_reason: null, outcome: null, outcome_actor: null, outcome_channel: null });
  });

  it('이유 없이 치울 수도 있다(옛 화면). 모르는 이유는 422', async () => {
    const id = await card();
    await call(dismiss, id, { mode: 'soft', cardVersion: 1 });
    assert.equal((await row(id)).owner_dismiss_reason, null);
    const other = await card();
    await assert.rejects(call(dismiss, other, { mode: 'soft', cardVersion: 1, reason: 'bored' }),
      (e) => e.status === 422 && e.details.fields[0].field === 'reason');
  });

  it('다른 매장 카드·없는 카드는 404', async () => {
    await assert.rejects(call(dismiss, randomUUID(), { mode: 'soft', cardVersion: 1, reason: 'wrong_content' }), (e) => e.status === 404);
  });
});
