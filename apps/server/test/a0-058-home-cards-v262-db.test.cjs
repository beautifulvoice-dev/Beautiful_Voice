require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');

// v2.6.2 A0-3(058): 홈 카드 새 종류·근거 연락 목록·원장이 치운 이유. 합성 매장·손님·번호만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const customer = randomUUID();
const future = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
const payload = (values = {}) => ({ summary: '합성 카드', receivedAt: new Date().toISOString(), ...values });

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'A0 cards'),($2,'A0 cards other')", shops);
  await admin.query(`INSERT INTO crm.customer (id,shop_id,name,phone,created_source) VALUES ($1,$2,'합성 손님','01055556666','web_manual')`,
    [customer, shop]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const contact = (shopId = shop) => db.withShop(shopId, (client) => client.query(
  `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text)
   VALUES ($1, $2, 'sms', now(), '01055556666', '합성 문의') RETURNING id`, [shopId, randomUUID()]).then((r) => r.rows[0].id));
const appointment = async () => {
  const id = randomUUID();
  await admin.query(`INSERT INTO crm.appointment (id,shop_id,customer_id,start_at,duration_min,created_source)
    VALUES ($1,$2,$3,$4,60,'web_manual')`, [id, shop, customer, future(48)]);
  return id;
};
const card = (values, shopId = shop) => db.withShop(shopId, (client) => {
  const row = { contact_id: null, contact_ids: [], expires_at: future(24), appointment_id: null, appointment_version: null,
    target_appointment_id: null, target_seen_version: null, payload: payload(), ...values };
  return client.query(
    `INSERT INTO crm.action_cards (shop_id, kind, available_at, contact_id, contact_ids, expires_at, appointment_id,
       appointment_version, target_appointment_id, target_seen_version, payload)
     VALUES ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [shopId, row.kind, row.contact_id, row.contact_ids, row.expires_at, row.appointment_id, row.appointment_version,
      row.target_appointment_id, row.target_seen_version, row.payload]).then((r) => r.rows[0]);
});
const erase = async (contactId) => {
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_system');
    const { rows: [row] } = await admin.query("SELECT crm.erase_inbound_contact($1, $2, 'retention.judged_72h') AS erased", [shop, contactId]);
    await admin.query('COMMIT');
    return row.erased;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
};

test('지금 카드 저장 코드는 그대로 돈다 — 처음 연락은 근거 목록에 저절로 든다', async () => {
  const contactId = await contact();
  const created = await db.withShop(shop, (tx) => createHomeCard(tx, shop, {
    contactId,
    payload: { kind: 'inquiry', summary: '합성 문의', receivedAt: new Date().toISOString(), customerName: null,
      customerPhone: '01055556666', askedStartAt: null },
  }));
  const { rows: [row] } = await admin.query('SELECT contact_ids FROM crm.action_cards WHERE id = $1', [created.id]);
  assert.deepEqual(row.contact_ids, [contactId]);
});

test('변경·취소 카드는 대상 예약과 본 판을 같이 갖고, 대상 없이도(후보 고르기 전) 만들 수 있다', async () => {
  const target = await appointment();
  const change = await card({ kind: 'booking_change', contact_id: await contact(), target_appointment_id: target, target_seen_version: 1 });
  assert.equal(change.target_appointment_id, target);
  await card({ kind: 'booking_cancel', contact_id: await contact() });
  await assert.rejects(card({ kind: 'booking_cancel', contact_id: await contact(), target_appointment_id: target }),
    { code: '23514', constraint: 'action_cards_target_pair' });
  await assert.rejects(card({ kind: 'booking_change', expires_at: null }), { code: '23514', constraint: 'action_cards_columns_by_kind' });
});

test('손님 묻기 카드는 캘린더 예약을 가리키고, 예약 하나에 대기 카드는 한 장', async () => {
  const target = await appointment();
  await card({ kind: 'customer_link', appointment_id: target, appointment_version: 1 });
  await assert.rejects(card({ kind: 'customer_link', appointment_id: target, appointment_version: 1 }), { code: '23505' });
  await assert.rejects(card({ kind: 'customer_link' }), { code: '23514', constraint: 'action_cards_columns_by_kind' });
  // 닫힌 뒤에는 같은 예약에 다시 만들 수 있다(회차당 한 장 인덱스에서 손님 묻기를 뺌).
  await admin.query(`UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'expired', resolved_at = now()
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'customer_link'`, [shop, target]);
  await card({ kind: 'customer_link', appointment_id: target, appointment_version: 1 });
});

test('후속 조치·명령 승인 카드는 만료·연락이 없고, 후속 조치는 이유·작업마다 한 장', async () => {
  const jobId = randomUUID();
  await card({ kind: 'follow_up', expires_at: null, payload: payload({ reason: 'naver_apply_failed', jobId }) });
  await assert.rejects(card({ kind: 'follow_up', expires_at: null, payload: payload({ reason: 'naver_apply_failed', jobId }) }),
    { code: '23505' });
  await card({ kind: 'follow_up', expires_at: null, payload: payload({ reason: 'relogin_required' }) });
  await card({ kind: 'command_confirm', expires_at: null });
  await assert.rejects(card({ kind: 'command_confirm' }), { code: '23514', constraint: 'action_cards_columns_by_kind' });
  await assert.rejects(card({ kind: 'follow_up', expires_at: null, contact_id: await contact() }),
    { code: '23514', constraint: 'action_cards_columns_by_kind' });
});

test('한 연락에서 행동 열쇠가 다르면 카드 여러 장(D-90), 같으면 한 장', async () => {
  const contactId = await contact();
  await card({ kind: 'booking_registration', contact_id: contactId, payload: payload({ actionKey: 'slot-1' }) });
  await card({ kind: 'booking_registration', contact_id: contactId, payload: payload({ actionKey: 'slot-2' }) });
  await assert.rejects(card({ kind: 'booking_registration', contact_id: contactId, payload: payload({ actionKey: 'slot-2' }) }),
    { code: '23505' });
});

test('근거 연락 목록은 같은 매장 연락만, 더하기만 된다', async () => {
  const first = await contact();
  const created = await card({ kind: 'inquiry', contact_id: first });
  const reply = await contact();
  await db.withShop(shop, (client) => client.query(
    'UPDATE crm.action_cards SET contact_ids = contact_ids || $2::uuid WHERE id = $1', [created.id, reply]));
  await assert.rejects(db.withShop(shop, (client) => client.query(
    "UPDATE crm.action_cards SET contact_ids = ARRAY[contact_id] WHERE id = $1", [created.id])),
  { code: '23514', constraint: 'action_cards_contact_ids_append_only' });
  const foreign = await contact(otherShop);
  await assert.rejects(db.withShop(shop, (client) => client.query(
    'UPDATE crm.action_cards SET contact_ids = contact_ids || $2::uuid WHERE id = $1', [created.id, foreign])),
  { code: '23503', constraint: 'action_cards_contact_ids_same_shop' });
});

test('이어진 답 연락도 말소에서 보호된다', async () => {
  const created = await card({ kind: 'inquiry', contact_id: await contact() });
  const reply = await contact();
  assert.equal(await erase(reply), true, '카드에 붙기 전에는 지울 수 있다');
  const kept = await contact();
  await db.withShop(shop, (client) => client.query(
    'UPDATE crm.action_cards SET contact_ids = contact_ids || $2::uuid WHERE id = $1', [created.id, kept]));
  assert.equal(await erase(kept), false);
  // 이미 말소된 연락은 카드에 붙일 수 없다(근거 원문이 없는 카드가 생기지 않게).
  await assert.rejects(db.withShop(shop, (client) => client.query(
    'UPDATE crm.action_cards SET contact_ids = contact_ids || $2::uuid WHERE id = $1', [created.id, reply])),
  { code: '23503', constraint: 'action_cards_contact_ids_same_shop' });
});

test('원장이 치운 이유는 원장이 치운 카드에만, 시스템은 대체·만료로 닫는다', async () => {
  const created = await card({ kind: 'inquiry', contact_id: await contact() });
  await assert.rejects(db.withShop(shop, (client) => client.query(
    `UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'superseded', owner_dismiss_reason = 'not_booking',
       resolved_at = now() WHERE id = $1`, [created.id])),
  { code: '23514', constraint: 'action_cards_owner_dismiss_only_user' });
  await db.withShop(shop, (client) => client.query(
    `UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'expired', resolved_at = now() WHERE id = $1`, [created.id]));
});

test('원장이 문의 카드를 치우면 이유를 적고 치우는 중 → 1분 틱이 치움(user)으로 확정한다', async () => {
  const created = await card({ kind: 'inquiry', contact_id: await contact() });
  // 3초 되돌리기 기한은 이미 지난 것으로 둔다(테스트가 기다리지 않게).
  await db.withShop(shop, (client) => client.query(
    `UPDATE crm.action_cards SET status = 'dismissing', owner_dismiss_reason = 'not_booking',
       undo_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [created.id]));
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_system');
    await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
    const { rowCount } = await admin.query(`UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'user', resolved_at = undo_until
      WHERE shop_id = $1 AND id = $2 AND status = 'dismissing' AND undo_until < clock_timestamp()`, [shop, created.id]);
    assert.equal(rowCount, 1);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
  const { rows: [row] } = await admin.query('SELECT status, dismiss_reason, owner_dismiss_reason FROM crm.action_cards WHERE id = $1',
    [created.id]);
  assert.deepEqual(row, { status: 'dismissed', dismiss_reason: 'user', owner_dismiss_reason: 'not_booking' });
});

test('카드 결과는 변경·취소·손님 묻기도 받고(066 카드 줄), 후속 조치에는 붙지 않는다', async () => {
  const change = await card({ kind: 'booking_change', contact_id: await contact() });
  await admin.query(`UPDATE crm.action_cards SET outcome = 'dismissed', outcome_actor = 'owner', outcome_channel = 'sms',
    outcome_decided_at = now() WHERE id = $1`, [change.id]);
  const { rows: [view] } = await admin.query('SELECT card_kind, outcome FROM crm.card_outcomes WHERE card_id = $1', [change.id]);
  assert.deepEqual(view, { card_kind: 'booking_change', outcome: 'dismissed' });
  const followUp = await card({ kind: 'follow_up', expires_at: null, payload: payload({ reason: 'naver_apply_failed', jobId: randomUUID() }) });
  await assert.rejects(admin.query(`UPDATE crm.action_cards SET outcome = 'dismissed', outcome_actor = 'owner',
    outcome_decided_at = now() WHERE id = $1`, [followUp.id]), { code: '23514', constraint: 'action_cards_outcome_kind' });
});
