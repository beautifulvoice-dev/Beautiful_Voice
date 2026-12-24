require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { listCardEvidence } = require('../dist/actions/card-evidence.js');
const { createHomeCard, listHomeCards } = require('../dist/actions/home-cards.js');

// 카드 근거 원문(PM 확정 12/24). 합성 매장·번호·글만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const PHONE = '01000005001';

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 원문 매장'), ($2, '합성 다른 매장')", shops);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const contact = async (values) => {
  const v = { channel: 'sms', at: '2026-12-20T01:00:00Z', text: null, transcript: null, direction: 'inbound', ...values };
  const { rows: [row] } = await admin.query(`
    INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text, transcript, direction)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, [shop, randomUUID(), v.channel, v.at, PHONE, v.text, v.transcript, v.direction]);
  return row.id;
};
const evidence = (id, shopId = shop) => db.withShopSnapshot(shopId, (tx) => listCardEvidence(tx, shopId, id));
const notFound = (error) => error.getStatus?.() === 404;

test('카드에 붙은 연락만 온 순서로 — 문자는 원문, 통화는 받아쓴 글, 없으면 null. 목록에는 원문이 없다', async () => {
  const first = await contact({ text: '합성 첫 문자', at: '2026-12-20T01:00:00Z' });
  const reply = await contact({ text: '합성 원장 답장', at: '2026-12-20T01:05:00Z', direction: 'outbound' });
  const call = await contact({ channel: 'call', transcript: '합성 통화 받아쓴 글', at: '2026-12-20T02:00:00Z' });
  const silent = await contact({ channel: 'call', at: '2026-12-20T03:00:00Z' });
  await contact({ text: '같은 번호의 합성 다른 문자', at: '2026-12-20T01:30:00Z' });
  const { id } = await db.withShop(shop, (tx) => createHomeCard(tx, shop, { contactId: call, payload: {
    kind: 'inquiry', summary: '합성 요약', receivedAt: new Date().toISOString(), customerName: null, customerPhone: PHONE, askedStartAt: null } }));
  await admin.query('UPDATE crm.action_cards SET contact_ids = contact_ids || $2::uuid[] WHERE id = $1', [id, [silent, reply, first]]);

  assert.deepEqual((await evidence(id)).items, [
    { id: first, channel: 'sms', direction: 'inbound', occurredAt: '2026-12-20T01:00:00.000Z', text: '합성 첫 문자' },
    { id: reply, channel: 'sms', direction: 'outbound', occurredAt: '2026-12-20T01:05:00.000Z', text: '합성 원장 답장' },
    { id: call, channel: 'call', direction: 'inbound', occurredAt: '2026-12-20T02:00:00.000Z', text: '합성 통화 받아쓴 글' },
    { id: silent, channel: 'call', direction: 'inbound', occurredAt: '2026-12-20T03:00:00.000Z', text: null },
  ]);
  const list = await db.withShopSnapshot(shop, (tx) => listHomeCards(tx, shop, null, 20));
  assert.ok(list.some((card) => card.id === id));
  assert.doesNotMatch(JSON.stringify(list), /합성 통화 받아쓴 글|합성 첫 문자/);

  await assert.rejects(evidence(id, otherShop), notFound, '다른 매장 카드는 없는 것으로');
  await assert.rejects(evidence('not-a-uuid'), notFound);
  await admin.query("UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'superseded', resolved_at = now() WHERE id = $1", [id]);
  await assert.rejects(evidence(id), notFound, '닫힌 카드는 원문을 내리지 않는다');
});
