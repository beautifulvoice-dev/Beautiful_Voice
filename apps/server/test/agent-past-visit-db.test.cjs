require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');

// "다녀간 예약" 카드(AC-AGT-23, DEC-217). 녹음이 약속 시각 뒤에 올라온 통화. 매장·손님·번호·대본은 합성, 모델은 가짜.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shop = randomUUID();
const PHONE = '01055700001';
const DAY = 86_400_000;
const seoulDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(ms));
const yesterday = seoulDate(Date.now() - DAY);
const tomorrow = seoulDate(Date.now() + DAY);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, call_agreed_auto_apply) VALUES ($1, '합성 다녀간 매장', true)", [shop]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성 단골', $2, 'web_manual')", [shop, PHONE]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

/** 연락 한 건(통화는 받아쓰기가 끝난 채)을 넣고 판정 작업자를 한 번 돌린다. */
async function judge({ channel = 'call', date = yesterday, agreement = 'agreed' }) {
  const call = channel === 'call';
  await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms,
      direction, capture_path, transcript, raw_text, status)
    VALUES ($1, $2, $3, now() - interval '30 hours', $4, $5, $6, 'inbound', $7, $8, $9, $10)`,
  [shop, randomUUID(), channel, PHONE, call ? 'recordings/synthetic/b' : null, call ? 60000 : null, call ? 'recording' : 'notification',
    call ? '손님: 어제 3시 돼요?\n원장: 네 3시로 잡을게요.' : null, call ? null : '3시로 예약할게요', call ? 'transcribed' : 'received']);
  const action = { key: 'a1', kind: 'booking_create', summary: '3시 예약', nameHint: null, whenText: '3시', date, time: '15:00',
    durationMin: null, menuHint: null, target: null, refersTo: null, agreement };
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'closed', actions: [action] }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
  const { rows: [card] } = await admin.query(`SELECT a.id, a.payload, a.expires_at, c.occurred_at, c.received_at
    FROM crm.action_cards a JOIN crm.inbound_contact c ON c.id = a.contact_id WHERE a.shop_id = $1 AND a.status = 'pending'`, [shop]);
  return card;
}

describe('다녀간 예약 카드', () => {
  it('약속 시각이 지난 통화 → 바로 반영하지 않고 다녀간 예약 카드, 만료는 받은 뒤 48시간', async () => {
    const card = await judge({});
    assert.equal(card.payload.pastVisit, true);
    assert.equal(card.payload.startAt, new Date(`${yesterday}T15:00:00+09:00`).toISOString());
    assert.equal(card.payload.receivedAt, card.occurred_at.toISOString(), '화면의 받음 시각은 통화한 때');
    assert.equal(card.expires_at.getTime(), card.received_at.getTime() + 2 * DAY, '만료는 서버가 받은 때부터');
    const { rows } = await admin.query('SELECT 1 FROM crm.appointment WHERE shop_id = $1', [shop]);
    assert.equal(rows.length, 0, '스위치가 켜져 있어도 지난 시각은 바로 반영하지 않는다');
    const list = await db.withShop(shop, (tx) => require('../dist/actions/home-cards.js').listHomeCards(tx, shop, null, 10));
    assert.deepEqual([list[0].pastVisit, list[0].quickAcceptable], [true, false]);
  });

  it('수락하면 지난 예약으로 기록하고 문자는 나가지 않는다(스위치를 켜고 보내도)', async () => {
    const card = await judge({});
    const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
    const body = { cardVersion: 1, changes: { sendConfirmation: true }, clearedBlanks: ['menu'], acceptSurface: 'web' };
    const request = { method: 'POST', url: `/api/actions/${card.id}/accept`, headers: { 'idempotency-key': randomUUID() }, body, ownerSurface: 'web' };
    const result = await service.accept(db, shop, card.id, request, response);
    assert.equal(result.outcome, 'accepted');
    assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'turned_off', scheduledAt: null });
    const { rows: [made] } = await admin.query('SELECT start_at, status FROM crm.appointment WHERE shop_id = $1', [shop]);
    assert.equal(made.start_at.toISOString(), card.payload.startAt);
    const { rows: sms } = await admin.query('SELECT kind, status FROM crm.sms_messages WHERE shop_id = $1', [shop]);
    assert.deepEqual(sms, []);
  });

  it('앞날 통화·지난 시각을 말한 글은 보통 등록 카드', async () => {
    await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = false WHERE id = $1', [shop]);
    assert.equal((await judge({ date: tomorrow })).payload.pastVisit, undefined);
    await admin.query('DELETE FROM crm.action_cards WHERE shop_id = $1', [shop]);
    assert.equal((await judge({ channel: 'sms' })).payload.pastVisit, undefined);
    await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = true WHERE id = $1', [shop]);
  });

  it('합의 전 통화(요청만)은 지난 시각이어도 다녀간 예약 표시를 붙이지 않는다(D-174, #328 리뷰)', async () => {
    await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = false WHERE id = $1', [shop]);
    // 제안(proposed)은 카드를 만들지 않는다(routing) — 요청만 한 통화로 본다.
    const card = await judge({ agreement: 'requested' });
    assert.equal(card.payload.pastVisit, undefined);
    assert.equal(card.payload.startAt, new Date(`${yesterday}T15:00:00+09:00`).toISOString(), '같은 지난 시각');
    await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = true WHERE id = $1', [shop]);
  });
});
