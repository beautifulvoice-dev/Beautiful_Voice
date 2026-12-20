require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { listCompletionActions } = require('../dist/actions/completion-read.service.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');

// S05 예약 등록·문의 카드 저장과 대기 목록(050, 계약 #229). 합성 매장·손님·번호만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const menu = randomUUID();
const known = randomUUID();
const hidden = randomUUID();
const future = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
const received = () => new Date().toISOString();
const list = (query = {}, shopId = shop) => db.withShopSnapshot(shopId, (tx) => listCompletionActions(tx, shopId, query));
const create = (input, shopId = shop) => db.withShop(shopId, (tx) => createHomeCard(tx, shopId, input));
const booking = (values = {}) => ({
  kind: 'booking_registration', summary: '합성 예약 요청', receivedAt: received(), customerName: '합성 손님', customerPhone: '01011112222',
  startAt: future(30), durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null, ...values,
});
const inquiry = (values = {}) => ({
  kind: 'inquiry', summary: '합성 문의', receivedAt: received(), customerName: null, customerPhone: '01033334444', askedStartAt: null, ...values,
});

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'S05 cards'),($2,'S05 other')", shops);
  await admin.query("INSERT INTO crm.menu (id,shop_id,name,default_duration_min) VALUES ($1,$2,'합성 메뉴',90)", [menu, shop]);
  await admin.query(`INSERT INTO crm.customer (id,shop_id,name,phone,created_source,active,deactivated_at) VALUES
    ($1,$3,'기존 손님','01055556666','web_manual',true,NULL), ($2,$3,'숨긴 손님','01077778888','web_manual',false,now())`, [known, hidden, shop]);
});

after(async () => {
  await db.onModuleDestroy();
  try {
    for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment', 'customer', 'menu']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

async function contact(shopId = shop, channel = 'sms') {
  const { rows: [row] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
    VALUES ($1, $2, $3, now(), '합성 문자') RETURNING id`, [shopId, randomUUID(), channel]);
  return row.id;
}

const pendingHome = async (shopId = shop) => (await list({ limit: '100' }, shopId)).items
  .filter((card) => card.kind === 'booking_registration' || card.kind === 'inquiry');

test('처음 보는 손님 예약 카드: 고객 id는 비고 카드 값이 계약 모양으로 내려간다 — 메뉴만 빈 카드는 바로 수락 가능', async () => {
  const contactId = await contact();
  const startAt = future(30);
  const { id, created } = await create({ contactId, payload: booking({ startAt }) });
  assert.equal(created, true);
  const card = (await pendingHome()).find((c) => c.id === id);
  assert.deepEqual(card, {
    id, status: 'pending', cardVersion: 1, channel: 'sms', receivedAt: card.receivedAt, expiresAt: new Date(startAt).toISOString(),
    summary: '합성 예약 요청', customerDeclined: false, customer: { id: null, name: '합성 손님', phone: '01011112222', hidden: false },
    kind: 'booking_registration', startAt, durationMin: null, menu: null, menuCheck: false, menuText: null, timeCheck: null,
    warnings: [], quickAcceptable: true, pastVisit: false, nameMismatch: null,
  });
});

test('같은 번호 고객에 붙는다(숨긴 고객이면 hidden) — 번호는 숫자만으로 맞춘다', async () => {
  const a = await create({ contactId: null, payload: booking({ customerPhone: '010-5555-6666', menuId: menu }) });
  const b = await create({ contactId: null, payload: inquiry({ customerPhone: '01077778888' }) });
  const cards = await pendingHome();
  const bookingCard = cards.find((c) => c.id === a.id);
  assert.deepEqual(bookingCard.customer, { id: known, name: '기존 손님', phone: '01055556666', hidden: false });
  assert.deepEqual(bookingCard.menu, { id: menu, name: '합성 메뉴' });
  assert.deepEqual(cards.find((c) => c.id === b.id).customer, { id: hidden, name: '숨긴 손님', phone: '01077778888', hidden: true });
});

test('적힌 시술명을 못 맞추면 메뉴는 비우고 이름과 "메뉴 확인"을 남긴다 — 깨끗한 카드가 아니다(D-155)', async () => {
  const { id } = await create({ contactId: null, payload: booking({ menuText: ' 속눈썹 연장 ', menuCheck: true }) });
  const card = (await pendingHome()).find((c) => c.id === id);
  assert.deepEqual([card.menu, card.menuText, card.menuCheck, card.quickAcceptable], [null, '속눈썹 연장', true, false]);
});

test('같은 받은 연락으로 두 번 만들면 카드는 하나다(앱 재전송·재시도)', async () => {
  const contactId = await contact();
  const first = await create({ contactId, payload: inquiry() });
  const again = await create({ contactId, payload: inquiry({ summary: '다시 온 같은 연락' }) });
  assert.deepEqual(again, { id: first.id, created: false });
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM crm.action_cards WHERE contact_id = $1', [contactId])).rows[0].n, 1);
});

test('만료: 날짜 후보 둘이면 늦은 쪽(D-157), 시각 없는 예약·문의는 받은 뒤 48시간 — 지난 카드는 목록에 없다', async () => {
  const [early, late] = [future(10), future(40)];
  const check = await create({ contactId: null, payload: booking({ startAt: null, timeCheck: { ruleStartAt: early, modelStartAt: late } }) });
  const receivedAt = received();
  const open = await create({ contactId: null, payload: inquiry({ receivedAt }) });
  const cards = await pendingHome();
  const timeCheck = cards.find((c) => c.id === check.id);
  assert.equal(timeCheck.expiresAt, new Date(late).toISOString());
  assert.equal(timeCheck.startAt, null);
  assert.equal(timeCheck.quickAcceptable, false, '날짜 후보가 둘이면 알림 수락 없음');
  assert.equal(cards.find((c) => c.id === open.id).expiresAt, new Date(Date.parse(receivedAt) + 48 * 3_600_000).toISOString());

  await admin.query("UPDATE crm.action_cards SET expires_at = now() - interval '1 minute' WHERE id = $1", [open.id]);
  assert.equal((await pendingHome()).some((c) => c.id === open.id), false);
});

test('문의 카드 답장 종류: 물어본 시각이 비어 있으면 "가능해요", 겹치거나 시각을 모르면 "다른 시간"(M5-R10)', async () => {
  const askedStartAt = future(50);
  const free = await create({ contactId: null, payload: inquiry({ askedStartAt }) });
  const unknown = await create({ contactId: null, payload: inquiry() });
  await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, 60, 'web_manual')`, [shop, known, future(70)]);
  const busy = await create({ contactId: null, payload: inquiry({ askedStartAt: future(70) }) });
  const cards = await pendingHome();
  assert.equal(cards.find((c) => c.id === free.id).suggestedReply, 'available');
  assert.equal(cards.find((c) => c.id === unknown.id).suggestedReply, 'other_time');
  assert.equal(cards.find((c) => c.id === busy.id).suggestedReply, 'other_time');
  const overlap = await create({ contactId: null, payload: booking({ startAt: future(70) }) });
  const overlapCard = (await pendingHome()).find((c) => c.id === overlap.id);
  assert.deepEqual(overlapCard.warnings.map((w) => w.code), ['OVERLAP_APPOINTMENT']);
  assert.equal(overlapCard.quickAcceptable, false);
});

test('목록은 완료 계열 카드 다음 예약·문의 카드를 생긴 순서로 잇고, 커서로 나눠도 빠지거나 겹치지 않는다', async () => {
  const seen = [];
  let cursor;
  do {
    const page = await list({ limit: '2', ...(cursor && { cursor }) });
    seen.push(...page.items.map((c) => c.id));
    cursor = page.nextCursor;
  } while (cursor);
  const all = (await list({ limit: '100' })).items.map((c) => c.id);
  assert.deepEqual(seen, all);
  assert.equal(new Set(seen).size, seen.length);
});

test('다른 매장의 카드는 보이지 않고, 다른 매장 메뉴·잘못된 내용은 422', async () => {
  const mine = await create({ contactId: null, payload: inquiry() });
  assert.equal((await pendingHome(otherShop)).some((c) => c.id === mine.id), false);
  await assert.rejects(create({ contactId: null, payload: booking({ menuId: menu }) }, otherShop), { status: 422 });
  await assert.rejects(create({ contactId: null, payload: booking({ customerPhone: '123' }) }), { status: 422 });
  await assert.rejects(create({ contactId: null, payload: booking({ startAt: '2026-12-10 10:00' }) }), { status: 422 });
  const otherContact = await contact(otherShop);
  await assert.rejects(create({ contactId: otherContact, payload: inquiry() }), { code: '23503' }, '다른 매장 연락은 FK가 막는다');
});

test('완료 계열 카드 칸은 예약·문의 카드에 쓸 수 없고, 예약·문의 카드는 내용·만료가 꼭 있다', async () => {
  await assert.rejects(admin.query(`INSERT INTO crm.action_cards (shop_id, kind, available_at, expires_at, payload)
    VALUES ($1, 'inquiry', now(), now() + interval '1 day', '{"summary":"x"}')`, [shop]), { code: '23514', constraint: 'action_cards_columns_by_kind' });
  await assert.rejects(admin.query(`INSERT INTO crm.action_cards (shop_id, kind, available_at, payload)
    VALUES ($1, 'inquiry', now(), '{"summary":"x","receivedAt":"2026-12-10T00:00:00Z"}')`, [shop]), { code: '23514' });
});

test('완료 카드 2장 뒤 예약 카드 3장 — limit 2로 넘겨도 완료 카드 먼저, 순위 100 → 0 커서 전환에서 빠지거나 겹치지 않는다 (#253 리뷰)', async () => {
  const s = randomUUID();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'S05 boundary')", [s]);
  const completion = [];
  for (const at of ['2026-11-29T08:00:00Z', '2026-11-29T09:00:00Z']) {
    const [customer, appointment, id] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query("INSERT INTO crm.customer (id,shop_id,name,phone,created_source) VALUES ($1,$2,'합성 완료',$3,'web_manual')",
      [customer, s, `0109${String(completion.length).padStart(7, '0')}`]);
    await admin.query(`INSERT INTO crm.appointment (id,shop_id,customer_id,start_at,duration_min,created_source)
      VALUES ($1,$2,$3,$4,60,'web_manual')`, [appointment, s, customer, at]);
    await admin.query(`INSERT INTO crm.action_cards (id,shop_id,customer_id,appointment_id,appointment_version,available_at,initial_deduction,priority_rank)
      VALUES ($1,$2,$3,$4,1,now(),'{"instrument":"prepaid","quantity":20000}',100)`, [id, s, customer, appointment]);
    completion.push(id);
  }
  const homes = [];
  for (let i = 0; i < 3; i += 1) homes.push((await create({ contactId: null, payload: inquiry({ summary: `합성 문의 ${i}` }) }, s)).id);
  const seen = [];
  let cursor;
  do {
    const page = await list({ limit: '2', ...(cursor && { cursor }) }, s);
    seen.push(...page.items.map((c) => c.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, [...completion, ...homes]);
  for (const table of ['event_log', 'action_cards', 'appointment', 'customer']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [s]);
  await admin.query('DELETE FROM crm.shop WHERE id = $1', [s]);
});

test('시각은 UTC ISO로 맞춰 저장하고, 못 맞춘 시술명은 표시와 상관없이 메뉴 확인, 숨긴 고객은 바로 수락에서 뺀다 (#253 리뷰, D-163·D-164)', async () => {
  const plus9 = new Date(Date.now() + 30 * 3_600_000);
  const local = new Date(plus9.getTime() + 9 * 3_600_000).toISOString().replace('Z', '+09:00');
  const a = await create({ contactId: null, payload: booking({ startAt: local, menuText: '모르는 시술', menuCheck: false }) });
  const b = await create({ contactId: null, payload: booking({ customerPhone: '01077778888', startAt: future(31) }) });
  const cards = await pendingHome();
  const cardA = cards.find((c) => c.id === a.id);
  assert.equal(cardA.startAt, plus9.toISOString());
  assert.deepEqual([cardA.menuCheck, cardA.quickAcceptable], [true, false]);
  const cardB = cards.find((c) => c.id === b.id);
  assert.deepEqual([cardB.customer.hidden, cardB.quickAcceptable], [true, false]);
});
