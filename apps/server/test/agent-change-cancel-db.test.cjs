require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');

// A6 변경·취소 카드: 받은 글 → 판정 작업자(가짜 모델) → 카드 → 대기 목록 → 미리 보기·수락. 매장·손님·번호·글은 합성.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shop = randomUUID();
const customer = randomUUID();
const PHONE = '01055570001';
const DAY = 86_400_000;
/** 서울 현지 날짜·시각 문자열. */
const local = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
};
const seoul = (date, time) => new Date(`${date}T${time}:00+09:00`);
const inDays = (n, time) => seoul(local(new Date(Date.now() + n * DAY)).date, time);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) VALUES ($1, '합성 변경 매장', '01000000000')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 손님', $3, 'web_manual')", [customer, shop, PHONE]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'inbound_contact', 'appointment', 'menu', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

beforeEach(async () => {
  for (const table of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'inbound_contact', 'appointment']) {
    await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
  }
});

const appointment = async (startAt) => {
  const id = randomUUID();
  await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, $4, 60, 'web_manual')`, [id, shop, customer, startAt]);
  return id;
};
const action = (fields) => ({ key: 'a1', kind: 'booking_change', summary: '예약 변경 요청', nameHint: null, whenText: null, date: null,
  time: null, durationMin: null, menuHint: null, target: { whenText: null, date: null, time: null }, refersTo: null, agreement: 'requested', ...fields });
/** 손님 글 한 건을 넣고 작업자를 한 번 돌린다. actions는 요청(openItemMap)을 받아 만든다. */
async function judge(text, actions) {
  await db.withShop(shop, (client) => client.query(`
    INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text, direction, capture_path, is_saved_contact, dedupe_hmac)
    VALUES ($1, $2, 'sms', now(), $3, $4, 'inbound', 'notification', false, $5)`, [shop, randomUUID(), PHONE, text, randomBytes(32)]));
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: actions(request) }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
}
const b1 = (request) => Object.keys(request.openItemMap).find((k) => k.startsWith('b'));
const homeCards = () => db.withShop(shop, (client) => listHomeCards(client, shop, null, 50));
const accept = (cardId, body, database = db) => {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/actions/${cardId}/accept`, headers: { 'idempotency-key': randomUUID() },
    body: { cardVersion: 1, changes: {}, acceptSurface: 'app', ...body }, ownerSurface: 'app' };
  return service.accept(database, shop, cardId, request, response);
};
const preview = (cardId, body = {}) => service.preview(db, shop, cardId, { cardVersion: 1, changes: {}, ...body });
const row = (table, id) => admin.query(`SELECT * FROM crm.${table} WHERE id = $1`, [id]).then((r) => r.rows[0]);
async function rejects(promise, status, code) {
  await assert.rejects(promise, (error) => { assert.equal(error.status, status); assert.equal(error.code, code); return true; });
}

describe('변경 카드', () => {
  it('b1을 다른 날로 옮겨 달라는 글 → 변경 카드가 목록에 보이고, 미리 보기는 저장하지 않고, 수락하면 예약이 옮겨진다', async () => {
    const before = inDays(5, '11:00');
    const appointmentId = await appointment(before);
    const next = local(new Date(before.getTime() + DAY));
    await judge('그 예약 하루 뒤 같은 시간으로 옮길 수 있어요?', (r) => [action({ refersTo: b1(r), date: next.date, time: '11:00', whenText: null })]);

    const [card] = await homeCards();
    assert.equal(card.kind, 'booking_change');
    assert.deepEqual([card.target.appointmentId, card.targetCandidates, card.candidateTotal, card.targetChanged], [appointmentId, [], 1, false]);
    assert.equal(card.startAt, seoul(next.date, '11:00').toISOString());
    assert.deepEqual(card.warnings, [], '옮기는 예약 자신과는 겹치지 않는다');
    assert.deepEqual([card.customer.id, card.customer.name], [customer, '합성 손님']);

    const shown = await preview(card.id);
    assert.deepEqual([shown.kind, shown.result, shown.startAt, shown.target.appointmentId], ['booking_change', 'as_is', card.startAt, appointmentId]);
    assert.equal((await row('appointment', appointmentId)).start_at.toISOString(), before.toISOString(), '미리 보기는 되돌린다');

    await rejects(accept(card.id, { nameCheck: { choice: 'keep' } }), 422, 'VALIDATION_FAILED');
    const done = await accept(card.id);
    assert.deepEqual([done.kind, done.result, done.previousStartAt, done.startAt], ['booking_change', 'as_is', before.toISOString(), card.startAt]);
    assert.equal((await row('appointment', appointmentId)).start_at.toISOString(), card.startAt);
    assert.equal((await row('action_cards', card.id)).status, 'resolved');
    const { rows: [outcome] } = await admin.query('SELECT outcome, card_kind, final_ref FROM crm.card_outcomes WHERE card_id = $1', [card.id]);
    assert.deepEqual([outcome.outcome, outcome.card_kind, outcome.final_ref.id], ['accepted_as_is', 'booking_change', appointmentId]);
    assert.equal((await homeCards()).length, 0);
  });

  it('메뉴만 바꾸고 길이를 정하지 않으면 새 메뉴 기본 길이로 저장한다(#323 리뷰)', async () => {
    const { rows: [menu] } = await admin.query(
      "INSERT INTO crm.menu (shop_id, name, default_duration_min) VALUES ($1, '합성 90분 관리', 90) RETURNING id", [shop]);
    const before = inDays(5, '15:00');
    const appointmentId = await appointment(before);
    const next = local(new Date(before.getTime() + DAY));
    await judge('그 예약 하루 뒤로 옮겨 주세요', (r) => [action({ refersTo: b1(r), date: next.date, time: '15:00' })]);
    const [card] = await homeCards();
    const shown = await preview(card.id, { changes: { menuId: menu.id } });
    assert.equal(shown.durationMin, 90, '미리 보기도 새 메뉴 길이');
    await accept(card.id, { changes: { menuId: menu.id } });
    const saved = await row('appointment', appointmentId);
    assert.deepEqual([saved.menu_id, saved.duration_min], [menu.id, 90]);
  });

  it('카드가 생긴 뒤 예약이 옮겨졌으면 목록은 targetChanged, 수락은 409 TARGET_CHANGED이고 카드는 그대로', async () => {
    const appointmentId = await appointment(inDays(6, '14:00'));
    const next = local(inDays(7, '14:00'));
    await judge('그 예약 다음날로 바꿔 주세요', (r) => [action({ refersTo: b1(r), date: next.date, time: '14:00' })]);
    await admin.query("UPDATE crm.appointment SET start_at = start_at + interval '1 hour' WHERE id = $1", [appointmentId]);
    const [card] = await homeCards();
    assert.equal(card.targetChanged, true);
    await rejects(accept(card.id), 409, 'TARGET_CHANGED');
    assert.equal((await row('action_cards', card.id)).status, 'pending');
  });

  it('AC-M5-17(D-158): 메모만 손으로 고쳐도 수락이 한 번 막히고 지금 예약이 보인다. 새 판으로 다시 수락하면 옮겨진다', async () => {
    const appointmentId = await appointment(inDays(10, '15:00'));
    const next = local(inDays(11, '14:00'));
    await judge('그 예약 토요일 2시로 옮겨 주세요', (r) => [action({ refersTo: b1(r), date: next.date, time: '14:00' })]);
    await admin.query("UPDATE crm.appointment SET memo = '합성 메모' WHERE id = $1", [appointmentId]);
    const [card] = await homeCards();
    assert.equal(card.targetChanged, true);
    await rejects(preview(card.id), 409, 'TARGET_CHANGED');
    assert.equal((await row('action_cards', card.id)).version, 1, '미리 보기는 카드를 고치지 않는다');
    const blocked = await accept(card.id).catch((e) => e);
    assert.deepEqual([blocked.status, blocked.code, blocked.details.target.appointmentId, blocked.details.cardVersion], [409, 'TARGET_CHANGED', appointmentId, 2]);
    const [shown] = await homeCards();
    assert.deepEqual([shown.cardVersion, shown.targetChanged, shown.status], [2, false, 'pending']);
    const done = await accept(card.id, { cardVersion: 2 });
    assert.equal(done.startAt, seoul(next.date, '14:00').toISOString());
    assert.equal((await row('action_cards', card.id)).status, 'resolved');
  });

  for (const cancelled of [false, true]) {
    it(`D-158: 수락 오류와 카드 갱신 사이에 예약을 다시 바꿈 (취소: ${cancelled})`, async () => {
      const appointmentId = await appointment(inDays(10, '15:00'));
      const next = local(inDays(11, '14:00'));
      await judge('그 예약 다음날로 바꿔 주세요', (r) => [action({ refersTo: b1(r), date: next.date, time: '14:00' })]);
      const [card] = await homeCards();
      await admin.query("UPDATE crm.appointment SET memo = '합성 메모' WHERE id = $1", [appointmentId]);
      const latestStart = inDays(10, '16:00');
      let transactions = 0;
      const database = {
        async withShop(shopId, callback) {
          if (++transactions === 2) {
            if (cancelled) await admin.query("UPDATE crm.appointment SET status = 'cancelled' WHERE id = $1", [appointmentId]);
            else await admin.query('UPDATE crm.appointment SET start_at = $2 WHERE id = $1', [appointmentId, latestStart]);
          }
          return db.withShop(shopId, callback);
        },
      };
      if (cancelled) {
        await rejects(accept(card.id, {}, database), 409, 'TARGET_CANCELLED');
        assert.equal((await row('action_cards', card.id)).version, card.cardVersion);
      } else {
        const error = await accept(card.id, {}, database).catch((err) => err);
        assert.equal(error.code, 'TARGET_CHANGED');
        const saved = await row('action_cards', card.id);
        assert.equal(error.details.cardVersion, saved.version);
        assert.equal(error.details.target.version, saved.payload.target.version);
        assert.equal(error.details.target.startAt, latestStart.toISOString());
        assert.equal(saved.payload.target.startAt, latestStart.toISOString());
        assert.equal((await accept(card.id, { cardVersion: saved.version })).previousStartAt, latestStart.toISOString());
      }
    });
  }

  it('D-158: 대상 예약이 이미 취소됐으면 409 TARGET_CANCELLED — 카드는 그대로(치우기만)', async () => {
    const appointmentId = await appointment(inDays(12, '11:00'));
    const next = local(inDays(13, '11:00'));
    await judge('그 예약 다음날로 바꿔 주세요', (r) => [action({ refersTo: b1(r), date: next.date, time: '11:00' })]);
    await admin.query("UPDATE crm.appointment SET status = 'cancelled' WHERE id = $1", [appointmentId]);
    const [card] = await homeCards();
    assert.equal(card.targetChanged, true);
    await rejects(accept(card.id), 409, 'TARGET_CANCELLED');
    const kept = await row('action_cards', card.id);
    assert.deepEqual([kept.status, kept.version], ['pending', 1]);
  });

  it('알림에서 바로 수락하면 409 CARD_NOT_CLEAN, 시각 후보 카드는 startAt 없이 422', async () => {
    await appointment(inDays(8, '10:00'));
    const next = local(inDays(9, '10:00'));
    await judge('그 예약 바꿀게요', (r) => [action({ refersTo: b1(r), date: next.date, time: '10:00', whenText: '모레 3시' })]);
    const [card] = await homeCards();
    assert.ok(card.timeCheck !== null);
    await rejects(accept(card.id, { acceptSurface: 'notification' }), 409, 'CARD_NOT_CLEAN');
    await rejects(accept(card.id), 422, 'VALIDATION_FAILED');
  });
});

describe('취소 카드', () => {
  it('날짜 없이 "예약 취소할게요" + 예정 예약 둘 → 후보 카드, 고르지 않으면 422, 고르면 그 예약만 취소', async () => {
    const first = await appointment(inDays(4, '11:00'));
    const second = await appointment(inDays(10, '15:00'));
    await judge('예약 취소할게요', () => [action({ kind: 'booking_cancel', summary: '예약 취소 요청' })]);
    const [card] = await homeCards();
    assert.equal(card.kind, 'booking_cancel');
    assert.deepEqual([card.target, card.targetCandidates.map((c) => c.appointmentId), card.candidateTotal], [null, [first, second], 2]);
    await rejects(accept(card.id), 422, 'VALIDATION_FAILED');
    const shown = await preview(card.id, { targetAppointmentId: second });
    assert.deepEqual([shown.kind, shown.target.appointmentId, shown.confirmationSms.willSend], ['booking_cancel', second, false]);
    assert.equal((await row('appointment', second)).status, 'scheduled');
    const done = await accept(card.id, { targetAppointmentId: second });
    assert.deepEqual([done.kind, done.appointmentId], ['booking_cancel', second]);
    assert.equal((await row('appointment', second)).status, 'cancelled');
    assert.equal((await row('appointment', first)).status, 'scheduled');
  });
});
