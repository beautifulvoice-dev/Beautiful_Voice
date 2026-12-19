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

// 상담만 메뉴(C-R2, AC-AGT-20·21, 설계 T-03). 매장·손님·번호·대본은 합성, 모델은 가짜.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shop = randomUUID();
const consultMenu = randomUUID();
const careMenu = randomUUID();
const PHONE = '01055800001';
const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(Date.now() + 86_400_000));

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 상담 매장')", [shop]);
  await admin.query(`INSERT INTO crm.menu (id, shop_id, name, default_duration_min) VALUES ($1, $3, '피부 상담', 15), ($2, $3, '복부 관리', 90)`,
    [consultMenu, careMenu, shop]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성 단골', $2, 'web_manual')", [shop, PHONE]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer', 'menu']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
  await admin.query('UPDATE crm.menu SET active = true WHERE shop_id = $1', [shop]);
});

/** 연락 한 건을 넣고 판정 작업자를 한 번 돌린다. 통화는 받아쓰기가 끝난 채. */
async function judge({ channel = 'call', time = '14:15', menuHint = '상담만', durationMin = null, refersTo = null }) {
  const call = channel === 'call';
  await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms,
      direction, capture_path, transcript, raw_text, status)
    VALUES ($1, $2, $3, now() - interval '2 minutes', $4, $5, $6, 'inbound', $7, $8, $9, $10)`,
  [shop, randomUUID(), channel, PHONE, call ? `recordings/synthetic/${randomUUID()}` : null, call ? 60000 : null, call ? 'recording' : 'notification',
    call ? '원장: 관리는 안 되고 상담만 2시 15분 어때요?\n손님: 네 좋아요.' : null, call ? null : '내일 오후 상담 후 복부 관리 되나요', call ? 'transcribed' : 'received']);
  const action = { key: 'a1', kind: 'booking_create', summary: '내일 예약', nameHint: null, whenText: '내일 오후', date: tomorrow, time,
    durationMin, menuHint, target: null, refersTo, agreement: call ? 'agreed' : 'requested' };
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action] }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
  const { rows } = await admin.query("SELECT id, payload FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending' ORDER BY created_at", [shop]);
  return rows;
}
async function accept(card, clearedBlanks = []) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { cardVersion: 1, changes: {}, clearedBlanks, acceptSurface: 'web' };
  const request = { method: 'POST', url: `/api/actions/${card.id}/accept`, headers: { 'idempotency-key': randomUUID() }, body, ownerSurface: 'web' };
  const { rows: [{ version }] } = await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [card.id]);
  body.cardVersion = version;
  await service.accept(db, shop, card.id, request, response);
  const { rows: [made] } = await admin.query('SELECT menu_id, duration_min, memo FROM crm.appointment WHERE shop_id = $1', [shop]);
  return made;
}

describe('상담만 메뉴', () => {
  it('상담 메뉴가 있는 매장: 카드 메뉴는 상담, 수락하면 메뉴 시간 15분', async () => {
    const [card] = await judge({});
    assert.deepEqual([card.payload.menuId, card.payload.menuCheck, card.payload.consult], [consultMenu, false, undefined]);
    assert.deepEqual(await accept(card), { menu_id: consultMenu, duration_min: 15, memo: null });
  });

  it('상담 메뉴가 없는 매장: 메뉴는 비고 메뉴 확인도 아니며, 수락하면 메모에 "상담"', async () => {
    await admin.query('UPDATE crm.menu SET active = false WHERE id = $1', [consultMenu]);
    const [card] = await judge({});
    assert.deepEqual([card.payload.menuId, card.payload.menuText, card.payload.menuCheck, card.payload.consult], [null, null, false, true]);
    assert.deepEqual(await accept(card, ['menu']), { menu_id: null, duration_min: 60, memo: '상담' });
  });

  it('T-03: 문자 카드(상담 후 복부 관리, 메뉴 확인) 대기 중 "상담만 2시 15분" 통화 → 같은 카드가 상담·15분', async () => {
    const [first] = await judge({ channel: 'sms', time: '14:00', menuHint: '상담 후 복부 관리', durationMin: 90 });
    assert.deepEqual([first.payload.menuId, first.payload.menuCheck, first.payload.durationMin], [careMenu, true, 90]);
    const cards = await judge({ refersTo: 'c1' });
    assert.equal(cards.length, 1, '새 카드가 아니라 같은 카드를 고친다');
    assert.deepEqual([cards[0].id, cards[0].payload.menuId, cards[0].payload.menuCheck, cards[0].payload.durationMin],
      [first.id, consultMenu, false, null], '길이는 메뉴 기본(15분)으로 돌아간다');
    assert.equal(cards[0].payload.startAt, new Date(`${tomorrow}T14:15:00+09:00`).toISOString());
  });

  it('AC-AGT-21: 메뉴가 있는 문자 카드에 메뉴를 말하지 않은 통화가 합쳐지면 앞 메뉴가 남는다', async () => {
    const [first] = await judge({ channel: 'sms', time: '14:00', menuHint: '복부 관리' });
    const [card] = await judge({ refersTo: 'c1', menuHint: null, time: '15:00' });
    assert.deepEqual([card.id, card.payload.menuId, card.payload.menuCheck], [first.id, careMenu, false]);
  });
});
