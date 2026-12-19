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

// 메뉴 맞추기 5단계와 별칭 배우기(M4-R9·R13, D-155·D-163, AC-AGT-19). 매장·손님·번호·글은 합성, 모델은 가짜.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shop = randomUUID();
const slimming = randomUUID();
const hydra = randomUUID();
const PHONE = '01055900001';
const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(Date.now() + 86_400_000));
let hour = 10;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 메뉴 매장')", [shop]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_duration_min) VALUES ($1, $3, '슬리밍 복부', 60), ($2, $3, '수분 관리', 50)",
    [slimming, hydra, shop]);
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
  await admin.query("UPDATE crm.menu SET aliases = '{}' WHERE shop_id = $1", [shop]);
});

/** 손님 문자 한 건을 판정해 새로 생긴 대기 카드를 돌려준다(시각은 매번 다르게 — 같은 카드로 합쳐지지 않게). */
async function judge(menuHint) {
  for (const table of ['action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
  await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, direction, raw_text)
    VALUES ($1, $2, 'sms', now() - interval '1 minute', $3, 'inbound', $4)`, [shop, randomUUID(), PHONE, `내일 ${menuHint} 예약할게요`]);
  const action = { key: 'a1', kind: 'booking_create', summary: '내일 예약', nameHint: null, whenText: '내일', date: tomorrow,
    time: `${String(hour++).padStart(2, '0')}:00`, durationMin: null, menuHint, target: null, refersTo: null, agreement: 'requested' };
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action] }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
  const { rows: [card] } = await admin.query("SELECT id, version, payload FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending'", [shop]);
  return card;
}
async function accept(card, menuId) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const body = { cardVersion: card.version, changes: menuId === undefined ? {} : { menuId }, clearedBlanks: [], acceptSurface: 'web' };
  const request = { method: 'POST', url: `/api/actions/${card.id}/accept`, headers: { 'idempotency-key': randomUUID() }, body, ownerSurface: 'web' };
  return service.accept(db, shop, card.id, request, response);
}
const aliases = () => admin.query('SELECT id, aliases FROM crm.menu WHERE shop_id = $1', [shop])
  .then((r) => Object.fromEntries(r.rows.map((m) => [m.id, m.aliases])));

describe('메뉴 맞추기 5단계와 별칭', () => {
  it('AC-AGT-19: "복부 관리" → 슬리밍 복부 추천(메뉴 확인). 원장이 눌러 수락하면 별칭이 되고 다음엔 깨끗한 카드', async () => {
    const card = await judge('복부 관리');
    assert.deepEqual([card.payload.menuId, card.payload.menuCheck], [slimming, true]);
    assert.equal((await accept(card, slimming)).outcome, 'accepted');
    assert.deepEqual(await aliases(), { [slimming]: ['복부관리'], [hydra]: [] });
    const next = await judge('복부  관리!');
    assert.deepEqual([next.payload.menuId, next.payload.menuCheck], [slimming, false], '③ 별칭으로 바로 맞음');
  });

  it('같은 별칭이 쉬는 메뉴에 남아 있으면 원장이 고른 메뉴로 옮긴다(별칭 하나는 메뉴 하나, 057)', async () => {
    await admin.query("UPDATE crm.menu SET aliases = '{복부수분}', active = false WHERE id = $1", [slimming]);
    try {
      const card = await judge('복부 수분');
      assert.deepEqual([card.payload.menuId, card.payload.menuCheck], [hydra, true], '⑤ 수분 관리의 첫 낱말');
      assert.equal((await accept(card, hydra)).outcome, 'accepted');
      assert.deepEqual(await aliases(), { [slimming]: [], [hydra]: ['복부수분'] });
    } finally {
      await admin.query('UPDATE crm.menu SET active = true WHERE id = $1', [slimming]);
    }
  });

  it('다른 켜진 메뉴 이름에도 들어 있는 흔한 낱말("관리")은 원장이 골라도 별칭으로 배우지 않는다(#330 리뷰)', async () => {
    const card = await judge('관리');
    assert.equal(card.payload.menuCheck, true);
    assert.equal((await accept(card, slimming)).outcome, 'accepted', '수락은 그대로 된다');
    assert.deepEqual(await aliases(), { [slimming]: [], [hydra]: [] }, '"수분 관리"에도 든 말이라 슬리밍 복부 별칭이 되지 않는다');
  });

  it('메뉴 확인이 아닌 카드(① 글자가 같음)는 별칭을 남기지 않는다', async () => {
    const card = await judge('수분 관리');
    assert.deepEqual([card.payload.menuId, card.payload.menuCheck], [hydra, false]);
    await accept(card);
    assert.deepEqual(await aliases(), { [slimming]: [], [hydra]: [] });
  });
});
