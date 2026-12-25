require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');

// 대표 번호에서 전해 온 문자 → "전달받은 문의"(PM 확정 12/24). 매장·손님·번호·글은 합성, 모델은 가짜.
// 전달한 사람이 고객 명단에 있고 예정 예약도 있는, 가장 잘못되기 쉬운 경우로 만든다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const [shop, relayer, appointment] = [randomUUID(), randomUUID(), randomUUID()];
const RELAY = '01000009001';
const NOW = new Date('2026-12-17T11:05:00Z');
const NOTICE = '[합성 매장] 합성 전달자님 12/19 14:00 예약 안내 문자입니다';
const savedSender = process.env.BV_SOLAPI_SENDER;

before(async () => {
  process.env.BV_SOLAPI_SENDER = RELAY;
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 전달 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 전달자', $3, 'web_manual')", [relayer, shop, RELAY]);
  await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, '2026-12-19T05:00:00Z', 60, 'web_manual')`, [appointment, shop, relayer]);
  await admin.query(`INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
      appointment_start_at, recipient_phone, rendered_body, byte_length, message_type, quota_reserved_at, claimed_at)
    VALUES ($1, $2, $3, 'relay-echo', 'pre_visit_auto', 'sent', $4, '2026-12-19T05:00:00Z', '01000009002', $5, 60, 'SMS', $4, $4)`,
  [shop, appointment, relayer, new Date(NOW.getTime() - 3_600_000), NOTICE]);
});
after(async () => {
  if (savedSender === undefined) delete process.env.BV_SOLAPI_SENDER; else process.env.BV_SOLAPI_SENDER = savedSender;
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'sms_messages', 'action_cards', 'inbound_contact', 'appointment', 'customer']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

const contact = (text, { phone = RELAY, direction = 'inbound', minutesAgo = 0 } = {}) => admin.query(`
  INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, received_at, counterpart_phone, raw_text, direction, capture_path, is_saved_contact, dedupe_hmac)
  VALUES ($1, $2, 'sms', $3, $3, $4, $5, $6, 'notification', true, $7) RETURNING id`,
[shop, randomUUID(), new Date(NOW.getTime() - minutesAgo * 60_000), phone, text, direction, randomBytes(32)]).then((r) => r.rows[0].id);
const action = (fields) => ({ key: 'a1', kind: 'booking_create', summary: '토요일 2시 예약 요청', nameHint: null, whenText: '토요일 2시', date: '2026-12-19',
  time: '14:00', durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', ...fields });
const run = async (actions) => {
  const requests = [];
  const llm = { complete: async (request) => {
    requests.push(request);
    return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: actions.length ? 'open' : 'none', actions }),
      model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null };
  } };
  await new JudgeWorker(db, llm, writeCards, () => new Date(NOW.getTime() + 1000)).runShop(shop);
  return requests;
};
const cards = () => admin.query('SELECT * FROM crm.action_cards WHERE shop_id = $1 ORDER BY created_at, id', [shop]).then((r) => r.rows);

test('예약·변경·취소를 전해 오면 전달자의 예약이 아니라 손님 미지정 문의 한 장 — 번호도 비운다', async () => {
  const id = await contact('합성 손님이 토요일 2시로 바꾸고 원래 예약은 취소해 달래요');
  const requests = await run([action({}), action({ key: 'a2', kind: 'booking_cancel', summary: '원래 예약 취소 요청',
    whenText: null, date: null, time: null, target: { whenText: null, date: null, time: null } })]);
  assert.deepEqual(requests[0].openItemMap, {}, '전달자의 예약·카드를 모델에 보이지 않는다');
  const all = await cards();
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].kind, all[0].customer_id, all[0].target_appointment_id, all[0].contact_ids], ['inquiry', null, null, [id]]);
  const { payload } = all[0];
  assert.deepEqual([payload.relayed, payload.customerPhone, payload.customerName, payload.askedStartAt, payload.summary],
    [true, null, null, null, '토요일 2시 예약 요청 / 원래 예약 취소 요청']);
  await admin.query("UPDATE crm.action_cards SET expires_at = now() + interval '1 day' WHERE id = $1", [all[0].id]);
  const [card] = await db.withShopSnapshot(shop, (tx) => listHomeCards(tx, shop, null, 20));
  assert.equal(card.relayed, true);
  assert.deepEqual(card.customer, { id: null, name: null, phone: null, hidden: false });
  const { rows } = await admin.query('SELECT status, version FROM crm.appointment WHERE shop_id = $1', [shop]);
  assert.deepEqual(rows, [{ status: 'scheduled', version: 1 }], '예약은 그대로');
  assert.equal((await admin.query('SELECT 1 FROM crm.sms_messages WHERE shop_id = $1', [shop])).rowCount, 1, '새 문자가 없다');
});

test('같은 대표 번호의 전달 두 건은 합치지 않고, 앞 전달 글을 다음 판정에 섞지 않는다', async () => {
  const first = await contact('합성 손님A가 토요일 2시 예약하고 싶대요', { minutesAgo: 10 });
  const second = await contact('합성 손님B가 예약 시간 바꾸고 싶대요');
  const requests = await run([action({})]);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1]), /손님A/);
  assert.deepEqual((await cards()).map((c) => c.contact_ids).sort(), [[first], [second]].sort());
});

test('매장 안내가 그대로 돌아온 글과 원장이 대표 번호로 보낸 글은 모델도 카드도 없다', async () => {
  const echo = await contact(NOTICE);
  const sent = await contact('토요일 2시로 바꿨다고 전해 주세요', { direction: 'outbound' });
  assert.equal((await run([action({})])).length, 0);
  assert.equal((await cards()).length, 0);
  const { rows } = await admin.query('SELECT id, filter_reason FROM crm.inbound_contact WHERE shop_id = $1', [shop]);
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.filter_reason])), { [echo]: 'echo', [sent]: 'outbound_context' });
});

test('예약 이야기가 아니면 카드가 없고, 다른 번호는 전처럼 예약 카드다', async () => {
  await contact('오늘 저녁에 회의 있어요');
  await run([]);
  assert.equal((await cards()).length, 0);
  await contact('토요일 2시 예약할게요', { phone: '01000009003' });
  await run([action({})]);
  assert.deepEqual((await cards()).map((c) => [c.kind, c.payload.customerPhone]), [['booking_registration', '01000009003']]);
});
