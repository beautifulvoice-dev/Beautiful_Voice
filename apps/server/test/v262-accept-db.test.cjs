require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');

// S05 예약 등록 카드 수락·미리 보기, 문의 카드 완료(v2.6.2 A7 /accept·/accept/preview·/reply). 합성 매장·손님·번호만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const menu = randomUUID();
const known = randomUUID();
const hidden = randomUUID();
const noPhone = randomUUID();
let hour = 72;
/** 겹치지 않게 카드마다 다른 시각(사흘 뒤부터 두 시간씩). 확정 문자·사전 안내가 서로 30분 안에 걸리지 않는다. */
const nextStart = () => new Date(Date.now() + (hour += 2) * 3_600_000).toISOString();

const booking = (values = {}) => ({
  kind: 'booking_registration', summary: '합성 예약 요청', receivedAt: new Date().toISOString(), customerName: '합성 손님',
  customerPhone: phone(), startAt: nextStart(), durationMin: null, menuId: menu, menuText: null, menuCheck: false, timeCheck: null, ...values,
});
const inquiry = (values = {}) => ({
  kind: 'inquiry', summary: '합성 문의', receivedAt: new Date().toISOString(), customerName: null, customerPhone: phone(), askedStartAt: null, ...values,
});
let serial = 100;
function phone() { serial += 1; return `0109000${String(serial).padStart(4, '0')}`; }

async function contact(shopId = shop, channel = 'sms') {
  const { rows: [row] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
    VALUES ($1, $2, $3, now(), '합성 문자') RETURNING id`, [shopId, randomUUID(), channel]);
  return row.id;
}
const create = async (payload, contactId = null, shopId = shop) => (await db.withShop(shopId, (tx) => createHomeCard(tx, shopId, { contactId, payload }))).id;

function call(method, cardId, body, { key = randomUUID(), shopId = shop } = {}) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/actions/${cardId}/${method}`, headers: { 'idempotency-key': key }, body, ownerSurface: 'web' };
  return service[method](db, shopId, cardId, request, response).then((result) => ({ result, response }));
}
const accept = (cardId, values = {}, options) => call('accept', cardId, { cardVersion: 1, changes: {}, acceptSurface: 'web', ...values }, options);
const reply = (cardId, values = {}, options) => call('reply', cardId, { cardVersion: 1, ...values }, options);
const preview = (cardId, values = {}) => service.preview(db, shop, cardId, { cardVersion: 1, changes: {}, ...values });

async function rejects(promise, status, code, details) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (details) assert.deepEqual(error.details, details);
    return true;
  });
}

const cardState = async (id) => (await admin.query('SELECT status, version FROM crm.action_cards WHERE id = $1', [id])).rows[0];
const outcome = async (id) => (await admin.query('SELECT outcome, card_kind, edited_fields, final_ref FROM crm.card_outcomes WHERE card_id = $1', [id])).rows[0];
const count = async (table, where = 'true', args = []) =>
  (await admin.query(`SELECT count(*)::int AS n FROM crm.${table} WHERE shop_id = $1 AND ${where}`, [shop, ...args])).rows[0].n;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) VALUES ($1, 'S05 accept', '01000000000'), ($2, 'S05 other', '01000000000')", shops);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name, default_duration_min, default_cleanup_min) VALUES ($1, $2, '합성 메뉴', 90, 10)", [menu, shop]);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, phone, created_source, active, deactivated_at) VALUES
    ($1, $4, '기존 손님', '01055556666', 'web_manual', true, NULL),
    ($2, $4, '숨긴 손님', '01077778888', 'web_manual', false, now()),
    ($3, $4, '번호 없는 손님', NULL, 'web_manual', true, NULL)`, [known, hidden, noPhone, shop]);
});

after(async () => {
  await db.onModuleDestroy();
  try {
    for (const table of ['card_outcomes', 'idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer', 'menu']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

test('처음 보는 손님 카드를 수락하면 고객·예약(24시간 되돌리기)·확정 문자 한 통이 한 번에 생기고 카드는 닫힌다', async () => {
  const contactId = await contact();
  const payload = booking();
  const id = await create(payload, contactId);
  const key = randomUUID();
  const { result, response } = await accept(id, {}, { key });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(
    [result.kind, result.outcome, result.result, result.editedFields, result.startAt, result.warnings, result.confirmationSms.willSend],
    ['booking_registration', 'accepted', 'as_is', [], payload.startAt, [], true]);
  const { rows: [appointment] } = await admin.query(`SELECT customer_id, menu_id, duration_min, cleanup_min, created_source, status, version,
    revertible_until > now() AS revertible FROM crm.appointment WHERE id = $1`, [result.appointmentId]);
  assert.deepEqual(appointment, { customer_id: result.customerId, menu_id: menu, duration_min: 90, cleanup_min: 10,
    created_source: 'sms', status: 'scheduled', version: result.appointmentVersion, revertible: true });
  const { rows: [customer] } = await admin.query('SELECT name, phone, created_source FROM crm.customer WHERE id = $1', [result.customerId]);
  assert.deepEqual(customer, { name: '합성 손님', phone: payload.customerPhone, created_source: 'sms' });
  assert.equal(await count('sms_messages', "appointment_id = $2 AND kind = 'booking_confirmed'", [result.appointmentId]), 1);
  assert.equal((await cardState(id)).status, 'resolved');
  assert.deepEqual(await outcome(id), { outcome: 'accepted_as_is', card_kind: 'booking', edited_fields: [],
    final_ref: { kind: 'appointment', id: result.appointmentId, version: result.appointmentVersion } });

  // 같은 키 재전송은 같은 결과를 재생한다 — 예약 하나, 문자 한 통(ST-M5-21).
  const again = await accept(id, {}, { key });
  assert.deepEqual(again.result, result);
  assert.equal(again.response.headers['Idempotent-Replayed'], 'true');
  assert.equal(await count('appointment', 'customer_id = $2', [result.customerId]), 1);
  // 다른 키로 다시 누르면 이미 처리된 카드다.
  await rejects(accept(id), 409, 'INVALID_TRANSITION', {});
});

test('버전이 다르면 409 VERSION_CONFLICT, 만료 시각부터는 409 CARD_EXPIRED(M5-R5) — 아무것도 쓰지 않는다', async () => {
  const stale = await create(booking());
  await rejects(accept(stale, { cardVersion: 2 }), 409, 'VERSION_CONFLICT', { currentVersion: 1 });
  const expiring = await create(booking());
  await admin.query('UPDATE crm.action_cards SET expires_at = now() WHERE id = $1', [expiring]);
  await rejects(accept(expiring, { cardVersion: 2 }), 409, 'CARD_EXPIRED');
  const inquiryCard = await create(inquiry());
  await admin.query('UPDATE crm.action_cards SET expires_at = now() - interval \'1 second\' WHERE id = $1', [inquiryCard]);
  await rejects(reply(inquiryCard, { cardVersion: 2 }), 409, 'CARD_EXPIRED');
  for (const id of [stale, expiring, inquiryCard]) assert.equal((await cardState(id)).status, 'pending');
});

test('다른 매장의 카드는 없는 카드(404)이고, 종류가 맞지 않으면 409 WRONG_KIND', async () => {
  const id = await create(booking());
  await rejects(accept(id, {}, { shopId: otherShop }), 404, 'NOT_FOUND');
  await rejects(reply(id), 409, 'INVALID_TRANSITION', { reason: 'WRONG_KIND' });
  const inquiryCard = await create(inquiry());
  await rejects(accept(inquiryCard), 409, 'INVALID_TRANSITION', { reason: 'WRONG_KIND' });
  await rejects(preview(inquiryCard), 409, 'INVALID_TRANSITION', { reason: 'WRONG_KIND' });
  assert.equal((await cardState(id)).status, 'pending');
});

test('빈 칸을 확인하지 않으면 422 BLANKS_UNCONFIRMED, 비우면 메뉴 없는 예약과 이름 뺀 확정 문자', async () => {
  const id = await create(booking({ customerName: null, menuId: null }));
  await rejects(accept(id), 422, 'BLANKS_UNCONFIRMED', { fields: ['customerName', 'menu'] });
  assert.equal((await cardState(id)).status, 'pending');
  const { result } = await accept(id, { clearedBlanks: ['customerName', 'menu'] });
  const { rows: [row] } = await admin.query(`SELECT a.menu_id, a.duration_min, c.name, s.rendered_body FROM crm.appointment a
    JOIN crm.customer c ON c.id = a.customer_id JOIN crm.sms_messages s ON s.appointment_id = a.id AND s.kind = 'booking_confirmed'
    WHERE a.id = $1`, [result.appointmentId]);
  assert.equal(row.menu_id, null);
  assert.equal(row.duration_min, 60, '메뉴·카드 길이가 없으면 60분');
  assert.match(row.name, /^010-9000-\d{4}$/, '이름 없는 손님은 번호를 이름으로(미-M6-8)');
  assert.doesNotMatch(row.rendered_body, /님, /, '빈 이름은 "{고객 이름}님, "을 빼고 보낸다(부록 91.1)');
});

test('못 맞춘 시술명을 비우면 예약 메모에 남긴다(D-164), 추천 메뉴는 눌러야 수락(D-163)', async () => {
  const unmatched = await create(booking({ menuId: null, menuText: '등 마사지', menuCheck: true }));
  const { result } = await accept(unmatched, { clearedBlanks: ['menu'] });
  const { rows: [row] } = await admin.query('SELECT memo FROM crm.appointment WHERE id = $1', [result.appointmentId]);
  assert.equal(row.memo, '연락에 적힌 시술명: 등 마사지');
  const recommended = await create(booking({ menuText: '합성', menuCheck: true }));
  await rejects(accept(recommended), 422, 'VALIDATION_FAILED', { fields: [{ field: 'menuId', code: 'REQUIRED' }] });
  assert.equal((await accept(recommended, { changes: { menuId: menu } })).result.result, 'as_is');
});

test('같은 번호의 숨긴 고객은 되살려 붙이고(M5-R6), 기존 고객의 빈 번호를 남의 번호로 채우면 409 PHONE_IN_USE', async () => {
  const id = await create(booking({ customerPhone: '01077778888' }));
  const { result } = await accept(id);
  assert.equal(result.customerId, hidden);
  assert.equal((await admin.query('SELECT active FROM crm.customer WHERE id = $1', [hidden])).rows[0].active, true);

  const taken = await create(booking());
  await rejects(accept(taken, { changes: { customerId: noPhone, customerPhone: '01055556666' } }), 409, 'PHONE_IN_USE');
  assert.equal((await cardState(taken)).status, 'pending');
  assert.equal((await admin.query('SELECT phone FROM crm.customer WHERE id = $1', [noPhone])).rows[0].phone, null);
  // 다른 기존 고객으로 바꿔 붙이면 고쳐서 수락(손님, D-137).
  const relinked = await accept(taken, { changes: { customerId: known } });
  assert.deepEqual([relinked.result.customerId, relinked.result.result, relinked.result.editedFields], [known, 'edited', ['customer']]);
});

test('겹치는 시각도 경고와 함께 저장하고, 폰 알림 수락은 깨끗하지 않은 카드를 409 CARD_NOT_CLEAN으로 돌려보낸다', async () => {
  const startAt = nextStart();
  await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, 60, 'web_manual')`, [shop, known, startAt]);
  const id = await create(booking({ startAt }));
  await rejects(accept(id, { acceptSurface: 'notification' }), 409, 'CARD_NOT_CLEAN', { reasons: ['WARNINGS'] });
  const { result } = await accept(id, { changes: { sendConfirmation: false } });
  assert.deepEqual(result.warnings.map((w) => w.code), ['OVERLAP_APPOINTMENT']);
  assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'turned_off', scheduledAt: null });
  assert.equal(await count('sms_messages', "appointment_id = $2 AND kind = 'booking_confirmed'", [result.appointmentId]), 0);
  // 메뉴만 빈 깨끗한 카드는 알림에서 고른 메뉴 하나로 수락된다(ST-M5-33).
  const clean = await create(booking({ menuId: null }));
  assert.equal((await accept(clean, { acceptSurface: 'notification', changes: { menuId: menu } })).result.outcome, 'accepted');
});

test('알림에서 메뉴 빈 카드에 긴 메뉴를 고르면 그 길이로 겹침을 본다 — 겹치면 409 CARD_NOT_CLEAN이고 아무것도 쓰지 않는다 (#273 리뷰)', async () => {
  const startAt = nextStart(); // 14:00이라고 보면
  hour += 2; // 뒤 테스트의 카드가 이 장면의 예약과 겹치지 않게 한 칸 더 띄운다
  const other = new Date(Date.parse(startAt) + 80 * 60_000).toISOString(); // 15:20
  await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, 60, 'web_manual')`, [shop, known, other]);
  const id = await create(booking({ startAt, menuId: null }));
  const appointments = await count('appointment');
  // 메뉴 없이 보면 60분(14:00~15:00)이라 겹치지 않지만, 고른 메뉴는 90분 + 정리 10분(~15:40)이라 15:20 예약과 겹친다.
  await rejects(accept(id, { acceptSurface: 'notification', changes: { menuId: menu } }), 409, 'CARD_NOT_CLEAN', { reasons: ['WARNINGS'] });
  assert.equal(await count('appointment'), appointments);
  assert.deepEqual(await cardState(id), { status: 'pending', version: 1 });
  // 앱에서 열어 수락하면 경고와 함께 저장된다(웹·앱 수동 저장은 경고와 함께 저장).
  const { result } = await accept(id, { changes: { menuId: menu, sendConfirmation: false } });
  assert.deepEqual(result.warnings.map((w) => w.code), ['OVERLAP_APPOINTMENT']);
});

test('미리 보기는 수락과 같은 판정을 보이지만 고객·예약·문자·카드를 바꾸지 않는다', async () => {
  const id = await create(booking({ menuId: null }));
  const before = [await count('customer'), await count('appointment'), await count('sms_messages'), await count('event_log')];
  const seen = await preview(id, { changes: { startAt: nextStart() } });
  assert.deepEqual([seen.kind, seen.cardVersion, seen.result, seen.blanks, seen.customer.action, seen.customer.id, seen.menu],
    ['booking_registration', 1, 'edited', ['menu'], 'create', null, null]);
  assert.ok(seen.editedFields.includes('time'), '값이 있던 시각을 바꾸면 고쳐서 수락');
  assert.equal(seen.durationMin, 60);
  assert.equal(seen.confirmationSms.willSend, true);
  assert.deepEqual([await count('customer'), await count('appointment'), await count('sms_messages'), await count('event_log')], before);
  assert.deepEqual(await cardState(id), { status: 'pending', version: 1 });
});

test('문의 카드 [문자 앱 열기]는 카드를 닫고 결과를 남긴다(서버는 답장을 보내지 않는다)', async () => {
  const contactId = await contact(shop, 'kakao');
  const id = await create(inquiry({ askedStartAt: nextStart() }), contactId);
  const key = randomUUID();
  const { result } = await reply(id, {}, { key });
  assert.deepEqual(result, { status: 'resolved' });
  assert.deepEqual((await reply(id, {}, { key })).result, result, '같은 키는 재생');
  assert.equal((await cardState(id)).status, 'resolved');
  assert.deepEqual((await outcome(id)).card_kind, 'inquiry');
  await rejects(reply(id), 409, 'INVALID_TRANSITION', {});
});
