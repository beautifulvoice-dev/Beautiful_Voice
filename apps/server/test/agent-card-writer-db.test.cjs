require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');

// A6 카드 쓰기. 판정 작업자 + 실제 카드 쓰기, 모델만 가짜. 매장·손님·번호·글은 합성.
// 받은 시각을 2026-12-17(목) 20:05 서울로 고정해 날짜가 흔들리지 않게 한다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const customer = randomUUID();
const KNOWN = '01055560001';
const STRANGER = '01055560002';
const NOW = new Date('2026-12-17T11:05:00Z');
const at = (local) => new Date(`${local}:00+09:00`);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 카드 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 손님', $3, 'web_manual')", [customer, shop, KNOWN]);
  await admin.query("INSERT INTO crm.menu (shop_id, name, aliases) VALUES ($1, '수분관리', '{수분}')", [shop]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment', 'menu', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

const contact = (phone, text, occurredAt = NOW) => db.withShop(shop, (client) => client.query(`
  INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text, direction, capture_path, is_saved_contact, dedupe_hmac)
  VALUES ($1, $2, 'sms', $3, $4, $5, 'inbound', 'notification', false, $6) RETURNING id`,
[shop, randomUUID(), occurredAt, phone, text, randomBytes(32)]).then((r) => r.rows[0].id));
const cards = () => admin.query("SELECT * FROM crm.action_cards WHERE shop_id = $1 ORDER BY created_at, payload->>'actionKey'", [shop]).then((r) => r.rows);
const card = (values) => admin.query(`
  INSERT INTO crm.action_cards (shop_id, customer_id, kind, status, resolved_at, dismiss_reason, available_at, contact_id, contact_ids, expires_at, payload)
  VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, now() + interval '3 days', $9) RETURNING id`,
[shop, values.customer ?? null, values.kind, values.status ?? 'pending', values.status ? new Date() : null, values.status ? 'user' : null,
  values.contactId, [values.contactId], values.payload]).then((r) => r.rows[0].id);
const registration = (startAt, phone = KNOWN) => ({ kind: 'booking_registration', summary: '합성 카드', receivedAt: NOW.toISOString(), customerName: null,
  customerPhone: phone, startAt, durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null });
const contactRow = (id) => admin.query('SELECT status, filter_reason FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);
const events = (type) => admin.query('SELECT count(*)::int AS n FROM crm.event_log WHERE shop_id = $1 AND event_type = $2', [shop, type]).then((r) => r.rows[0].n);

const action = (fields) => ({ key: 'a1', kind: 'booking_create', summary: '문자로 예약 요청', nameHint: null, whenText: null, date: null,
  time: null, durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', ...fields });
const run = async (actions, threadState = 'open') => {
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: actions.length ? threadState : 'none', actions: typeof actions === 'function' ? actions(request) : actions }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  return new JudgeWorker(db, llm, writeCards, () => new Date(NOW.getTime() + 1000)).runShop(shop);
};

describe('카드 쓰기 — 설계 6절', () => {
  it('멘토링 예시: c1(토 14:00)을 화요일로 바꾸면 그 카드를 고치고(버전 올림) 새 연락을 근거로 붙인다', async () => {
    const first = await contact(KNOWN, '토요일 2시 수분관리 될까요?', new Date(NOW.getTime() - 3_600_000));
    await admin.query("UPDATE crm.inbound_contact SET status = 'structured', judged_at = now() WHERE id = $1", [first]);
    const c1 = await card({ kind: 'booking_registration', customer, contactId: first, payload: registration(at('2026-12-19T14:00').toISOString()) });
    const now = await contact(KNOWN, '그거 화요일 걸로 바꿀 수 있어요?');
    assert.equal((await run([action({ kind: 'booking_change', refersTo: 'c1', target: { whenText: '토요일 2시', date: '2026-12-19', time: '14:00' }, whenText: '화요일', date: '2026-12-22', time: '14:00', summary: '토요일 예약을 화요일로 변경 요청' })])).judged, 1);
    const [only] = await cards();
    assert.equal(only.id, c1);
    assert.equal(only.version, 2);
    assert.equal(only.payload.startAt, '2026-12-22T05:00:00.000Z');
    assert.equal(only.payload.summary, '토요일 예약을 화요일로 변경 요청');
    assert.deepEqual(only.contact_ids, [first, now]);
    assert.equal((await contactRow(now)).status, 'structured');
  });

  it('모르는 번호의 "토 2시나 3시": 시각마다 등록 카드(K-R1), 앞선 문의 카드는 대체(K-R4)', async () => {
    const asked = await contact(STRANGER, '토요일 비는 시간 있어요?', new Date(NOW.getTime() - 600_000));
    await admin.query("UPDATE crm.inbound_contact SET status = 'structured', judged_at = now() WHERE id = $1", [asked]);
    const inquiry = await card({ kind: 'inquiry', contactId: asked,
      payload: { kind: 'inquiry', summary: '합성 문의', receivedAt: NOW.toISOString(), customerName: null, customerPhone: STRANGER, askedStartAt: null } });
    await contact(STRANGER, '토요일 2시나 3시 수분 될까요');
    await run([
      action({ key: 'a1', whenText: '토요일 2시', date: '2026-12-19', time: '14:00', menuHint: '수분' }),
      action({ key: 'a2', whenText: '토요일 3시', date: '2026-12-19', time: '15:00', menuHint: '수분' }),
    ]);
    const all = await cards();
    const made = all.filter((c) => c.kind === 'booking_registration');
    assert.deepEqual(made.map((c) => [c.payload.actionKey, c.payload.startAt, c.payload.menuCheck, c.customer_id]),
      [['a1', '2026-12-19T05:00:00.000Z', false, null], ['a2', '2026-12-19T06:00:00.000Z', false, null]]);
    assert.ok(made.every((c) => c.payload.menuId !== null && c.payload.customerPhone === STRANGER));
    const old = all.find((c) => c.id === inquiry);
    assert.deepEqual([old.status, old.dismiss_reason], ['dismissed', 'superseded']);
    assert.equal(await events('card.created'), 2);
    assert.equal(await events('card.superseded'), 1);
    const { rows: [result] } = await admin.query('SELECT outcome, card_kind FROM crm.card_outcomes WHERE card_id = $1', [inquiry]);
    assert.deepEqual([result.outcome, result.card_kind], ['superseded', 'inquiry'], '대체도 결과로 남는다(분모 밖)');
  });

  it('대상 없는 변경 문의는 표시를 저장하고, 같은 손님의 다른 새 예약이 와도 남는다(D-88)', async () => {
    await contact(STRANGER, '예약을 24일 3시로 옮겨 주세요', new Date(NOW.getTime() - 600_000));
    await run([action({ kind: 'booking_change', target: { whenText: null, date: null, time: null }, whenText: '24일 오후 3시', date: '2026-12-24', time: '15:00', summary: '24일 3시로 변경 요청' })]);
    const [asked] = await cards();
    assert.deepEqual([asked.kind, asked.payload.request, asked.payload.askedStartAt], ['inquiry', 'change', '2026-12-24T06:00:00.000Z']);
    await contact(STRANGER, '친구도 토요일 2시 수분 예약할게요');
    await run((request) => {
      assert.equal(request.openItemMap.c1, asked.id, '대기 문의를 보고 판정한다');
      return [action({ whenText: '토요일 2시', date: '2026-12-19', time: '14:00', menuHint: '수분' })];
    });
    assert.deepEqual((await cards()).map((c) => [c.kind, c.status]).sort(), [['booking_registration', 'pending'], ['inquiry', 'pending']]);
    const shown = (await db.withShop(shop, (client) => listHomeCards(client, shop, null, 10))).find((c) => c.id === asked.id);
    assert.equal('request' in shown, false, '표시는 응답에 나가지 않는다');
  });

  it('b1 예정 예약 취소 → 그 예약을 대상으로 취소 카드(target_appointment_id·본 버전)', async () => {
    const appointmentId = randomUUID();
    await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
      VALUES ($1, $2, $3, $4, 60, 'web_manual')`, [appointmentId, shop, customer, at('2026-12-23T11:00')]);
    await contact(KNOWN, '23일 예약 취소할게요');
    await run((request) => [action({ kind: 'booking_cancel', refersTo: Object.keys(request.openItemMap).find((k) => k.startsWith('b')), target: { whenText: '23일', date: '2026-12-23', time: null }, summary: '23일 예약 취소 요청' })]);
    const [made] = await cards();
    assert.deepEqual([made.kind, made.target_appointment_id, made.target_seen_version, made.customer_id], ['booking_cancel', appointmentId, 1, customer]);
    assert.deepEqual([made.payload.target.appointmentId, made.payload.candidates], [appointmentId, []]);
    assert.equal(made.expires_at.toISOString(), at('2026-12-23T11:00').toISOString());
  });

  it('원장이 치운 카드와 같은 시각이면 다시 만들지 않는다(K-R6) — 연락은 맥락으로 남는다', async () => {
    const before = await contact(KNOWN, '토요일 2시요', new Date(NOW.getTime() - 3_600_000));
    await card({ kind: 'booking_registration', customer, status: 'dismissed', contactId: before, payload: registration(at('2026-12-19T14:00').toISOString()) });
    const now = await contact(KNOWN, '토요일 2시 예약이요');
    await run([action({ whenText: '토요일 2시', date: '2026-12-19', time: '14:00' })]);
    assert.equal((await cards()).filter((c) => c.status === 'pending').length, 0);
    assert.equal((await contactRow(now)).status, 'context');
  });

  it('할 일이 없는 모르는 번호 → ignored + judged_non_booking, 카드 없음', async () => {
    const id = await contact(STRANGER, '예약 말고 그냥 안부 문자예요');
    await run([]);
    assert.deepEqual(await contactRow(id), { status: 'ignored', filter_reason: 'judged_non_booking' });
    assert.equal((await cards()).length, 0);
  });

  it('모델 날짜와 서버 날짜가 다르면 timeCheck 카드(시각 비움)', async () => {
    await contact(KNOWN, '다음주 화요일 3시 될까요');
    await run([action({ whenText: '다음주 화요일 3시', date: '2026-12-15', time: '15:00' })]);
    const [made] = await cards();
    assert.equal(made.payload.startAt, null);
    assert.deepEqual(made.payload.timeCheck, { ruleStartAt: '2026-12-22T06:00:00.000Z', modelStartAt: '2026-12-15T06:00:00.000Z' });
  });

  it('며칠 전 문자가 이제 올라오면: 받음 시각은 온 때, 만료는 서버가 받은 뒤 48시간. 카드를 고쳐도 같다', async () => {
    const DAY = 86_400_000;
    const sent = new Date(NOW.getTime() - 5 * DAY);
    const receivedAt = async (id) => (await admin.query('SELECT received_at FROM crm.inbound_contact WHERE id = $1', [id])).rows[0].received_at.getTime();
    const asked = await contact(STRANGER, '수분관리 가격이 어떻게 돼요?', sent);
    await run([action({ kind: 'inquiry', summary: '가격 문의' })]);
    const [inquiry] = await cards();
    assert.equal(inquiry.kind, 'inquiry');
    assert.equal(inquiry.payload.receivedAt, sent.toISOString());
    assert.equal(inquiry.expires_at.getTime(), await receivedAt(asked) + 2 * DAY);

    const first = await contact(KNOWN, '예약하고 싶어요', sent);
    await run([action({ summary: '예약 요청' })]);
    const booking = async () => (await cards()).find((c) => c.kind === 'booking_registration');
    const made = await booking();
    assert.equal(made.payload.startAt, null);
    assert.equal(made.payload.receivedAt, sent.toISOString());
    assert.equal(made.expires_at.getTime(), await receivedAt(first) + 2 * DAY);

    await contact(KNOWN, '수분관리로요', new Date(sent.getTime() + 60_000));
    await run([action({ refersTo: 'c1', menuHint: '수분', summary: '수분관리 예약 요청' })]);
    const updated = await booking();
    assert.deepEqual([updated.id, updated.payload.summary, updated.payload.startAt], [made.id, '수분관리 예약 요청', null]);
    assert.equal(updated.payload.receivedAt, sent.toISOString());
    assert.equal(updated.expires_at.getTime(), made.expires_at.getTime(), '고친 뒤에도 만료가 당겨지지 않는다');
  });

  it('#178: 손님이 거절하면 카드를 닫지 않고 "손님이 거절함" 표시만 붙인다(목록 customerDeclined)', async () => {
    const first = await contact(KNOWN, '토요일 2시 수분관리 될까요?', new Date(NOW.getTime() - 3_600_000));
    await admin.query("UPDATE crm.inbound_contact SET status = 'structured', judged_at = now() WHERE id = $1", [first]);
    const c1 = await card({ kind: 'booking_registration', customer, contactId: first, payload: registration(at('2026-12-19T14:00').toISOString()) });
    const before = await db.withShop(shop, (client) => listHomeCards(client, shop, null, 10));
    assert.equal(before[0].customerDeclined, false);
    const now = await contact(KNOWN, '아 그날은 안 될 것 같아요');
    await run([action({ refersTo: 'c1', agreement: 'declined', summary: '손님이 거절' })]);
    const [only] = await cards();
    assert.deepEqual([only.id, only.status, only.payload.customerDeclined], [c1, 'pending', true]);
    assert.deepEqual(only.contact_ids, [first, now]);
    const listed = await db.withShop(shop, (client) => listHomeCards(client, shop, null, 10));
    assert.equal(listed[0].customerDeclined, true);
    // #336 리뷰: 표시가 붙으면 카드 판이 오른다(066 action_cards_next_version). 거절 전 화면이 쥔 판으로는 수락·미리 보기가 막힌다.
    assert.ok(listed[0].cardVersion > before[0].cardVersion, `${before[0].cardVersion} → ${listed[0].cardVersion}`);
    const accept = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
    await assert.rejects(accept.preview(db, shop, c1, { cardVersion: before[0].cardVersion, changes: {} }),
      (error) => { assert.equal(error.status, 409); assert.equal(error.code, 'VERSION_CONFLICT'); return true; });
  });
});
