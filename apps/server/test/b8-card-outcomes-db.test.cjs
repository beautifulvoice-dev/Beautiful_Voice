require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { recordCardOutcome, undoCardDismissal } = require('../dist/common/card-outcome.js');

// B8-2 카드 결과(M12-R2·R3): 카드마다 결과 하나, 수락이면 처음 제안·본 값·최종 값·고친 칸 넷. 이름·번호는 남지 않는다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'B8-2 shop'), ($2, 'B8-2 other shop')", shops);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

// 합성 값만 쓴다.
const customer = { kind: 'customer', customerId: randomUUID() };
const menuA = randomUUID();
const menuB = randomUUID();
const v1 = { customer, date: '2026-12-10', time: '14:00', durationMin: 60, menuId: menuA };
// 결과는 카드 줄에 남으므로(066) 카드가 먼저 있어야 한다. withContact면 받은 연락에서 생긴 카드.
const newCard = async ({ withContact = false, kind = 'booking_registration', shopId = shop } = {}) => {
  let contactId = null;
  if (withContact) {
    contactId = (await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
      VALUES ($1, $2, 'sms', now(), '합성 문의') RETURNING id`, [shopId, randomUUID()])).rows[0].id;
  }
  const { rows: [row] } = await admin.query(`INSERT INTO crm.action_cards (shop_id, kind, available_at, contact_id, expires_at, payload)
    VALUES ($1, $2, now(), $3, now() + interval '1 day', $4) RETURNING id`,
  [shopId, kind, contactId, { summary: '합성 카드', receivedAt: new Date().toISOString() }]);
  return { cardId: row.id, contactId };
};
const accepted = async (input) => {
  const { cardId, contactId } = await newCard({ withContact: true });
  return {
    outcome: 'accepted', cardId, cardKind: 'booking', actor: 'owner', contactId, channel: 'sms',
    seenVersion: 1, initial: v1, seen: v1, final: v1, finalRef: { kind: 'appointment', id: randomUUID(), version: 1 },
    acceptSurface: 'web', ...input,
  };
};
const outcomeRow = (cardId) => admin.query('SELECT * FROM crm.card_outcomes WHERE shop_id = $1 AND card_id = $2', [shop, cardId])
  .then((r) => r.rows[0]);

test('1판 14시 → 2판 15시, 2판을 보고 15시로 수락: 본 판 기준 그대로, 처음 제안 기준 시각 고침 — 값 넷이 남고 처음 제안은 안 덮인다 (ST-M12-5·25)', async () => {
  const v2 = { ...v1, time: '15:00' };
  const input = await accepted({ seenVersion: 2, seen: v2, final: v2, acceptSurface: 'notification', elapsedMs: 42000 });
  const result = await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  assert.deepEqual(result, { outcome: 'accepted_as_is', editedFields: [] });

  const row = await outcomeRow(input.cardId);
  assert.equal(row.outcome, 'accepted_as_is');
  assert.equal(row.seen_version, 2);
  assert.deepEqual(row.initial_fields, v1);
  assert.deepEqual(row.seen_fields, v2);
  assert.deepEqual(row.final_fields, v2);
  assert.deepEqual(row.edited_fields, []);
  assert.deepEqual(row.edited_fields_vs_initial, ['time']);
  assert.deepEqual(row.final_ref, input.finalRef);
  assert.equal(row.contact_id, input.contactId);
  assert.equal(row.channel, 'sms');

  // 같은 트랜잭션에서 행동 기록도 남는다. trace는 받은 연락의 trace_id(A10 — 판정·카드 생성과 한 줄).
  const { rows: [event] } = await admin.query(`
    SELECT event_type, result_code, actor, target_id, before_ref, after_ref, accept_surface, elapsed_ms FROM crm.event_log
    WHERE shop_id = $1 AND trace_id = (SELECT trace_id FROM crm.inbound_contact WHERE id = $2)`, [shop, input.contactId]);
  assert.deepEqual(event, {
    event_type: 'card.accepted', result_code: 'as_is', actor: 'owner', target_id: input.cardId,
    before_ref: { kind: 'action_card', id: input.cardId, version: 2 }, after_ref: input.finalRef,
    accept_surface: 'notification', elapsed_ms: 42000, // D-135: 어디서 수락했는지와 걸린 시간
  });
});

test('값이 있던 메뉴를 바꿔 수락하면 고쳐서 수락, 빈 메뉴를 채우면 그대로 (AC-M12-11·12)', async () => {
  const edited = await accepted({ final: { ...v1, menuId: menuB } });
  const emptyMenu = { ...v1, menuId: null };
  const filled = await accepted({ initial: emptyMenu, seen: emptyMenu, final: v1 });
  await database.withShop(shop, async (tx) => {
    assert.deepEqual(await recordCardOutcome(tx, shop, edited), { outcome: 'accepted_edited', editedFields: ['menu'] });
    assert.deepEqual(await recordCardOutcome(tx, shop, filled), { outcome: 'accepted_as_is', editedFields: [] });
  });
  assert.equal((await outcomeRow(edited.cardId)).outcome, 'accepted_edited');
});

test('치움·만료·대체는 값 없이 결과만 남는다. 원장 명령 카드는 받은 연락 없이 카드 ID가 trace다', async () => {
  const { cardId } = await newCard({ kind: 'inquiry' });
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, { outcome: 'expired', cardId, cardKind: 'inquiry', actor: 'system' }));
  const row = await outcomeRow(cardId);
  assert.equal(row.outcome, 'expired');
  assert.equal(row.contact_id, null);
  assert.equal(row.seen_fields, null);
  assert.equal(row.edited_fields, null);
  const { rows } = await admin.query('SELECT event_type FROM crm.event_log WHERE shop_id = $1 AND trace_id = $2', [shop, cardId]);
  assert.deepEqual(rows.map((r) => r.event_type), ['card.expired']);
});

test('3초 실행 취소한 치움은 결과에서 지워지고, 다른 결과는 지울 수 없다 (ST-M12-8·11)', async () => {
  const { cardId: dismissed } = await newCard();
  const { cardId: expired } = await newCard();
  await database.withShop(shop, async (tx) => {
    await recordCardOutcome(tx, shop, { outcome: 'dismissed', cardId: dismissed, cardKind: 'booking', actor: 'owner' });
    await recordCardOutcome(tx, shop, { outcome: 'expired', cardId: expired, cardKind: 'booking', actor: 'system' });
  });
  assert.equal(await database.withShop(shop, (tx) => undoCardDismissal(tx, shop, dismissed)), true);
  assert.equal(await outcomeRow(dismissed), undefined);
  // 치움 아닌 결과는 지우지 못한다 — 직접 비워도 DB가 막는다(066 action_cards_outcome_final).
  await assert.rejects(database.withShop(shop, (tx) => tx.query(
    'UPDATE crm.action_cards SET outcome = NULL, outcome_actor = NULL, outcome_decided_at = NULL WHERE shop_id = $1 AND id = $2',
    [shop, expired])), { code: '23514', constraint: 'action_cards_outcome_final' });
  assert.equal(await database.withShop(shop, (tx) => undoCardDismissal(tx, shop, expired)), false);
  assert.equal((await outcomeRow(expired)).outcome, 'expired');
});

test('1분 지난 치움은 실행 취소로도 지워지지 않는다 — 치움 숫자를 DB가 지킨다', async () => {
  const { cardId: old } = await newCard();
  await admin.query(`UPDATE crm.action_cards SET outcome = 'dismissed', outcome_actor = 'owner',
    outcome_decided_at = clock_timestamp() - interval '2 minutes' WHERE shop_id = $1 AND id = $2`, [shop, old]);
  assert.equal(await database.withShop(shop, (tx) => undoCardDismissal(tx, shop, old)), false);
  assert.equal((await outcomeRow(old)).outcome, 'dismissed');
});

test('결과는 카드마다 하나이고 고칠 수 없다', async () => {
  const input = await accepted();
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  await assert.rejects(database.withShop(shop, (tx) => recordCardOutcome(tx, shop, { ...input, outcome: 'dismissed' })),
    { code: '23514', constraint: 'action_cards_outcome_final' });
  await assert.rejects(database.withShop(shop, (tx) => tx.query(
    "UPDATE crm.action_cards SET outcome = 'accepted_edited' WHERE shop_id = $1 AND id = $2", [shop, input.cardId])),
  { code: '23514', constraint: 'action_cards_outcome_final' });
  await assert.rejects(database.withShop(shop, (tx) => tx.query('UPDATE crm.card_outcomes SET outcome = NULL')), { code: '42501' },
    '호환 뷰는 읽기 전용');
});

test('버전 충돌로 롤백된 수락은 결과가 남지 않는다 (ST-M12-10)', async () => {
  const input = await accepted();
  await assert.rejects(database.withShop(shop, async (tx) => {
    await recordCardOutcome(tx, shop, input);
    throw Object.assign(new Error('synthetic version conflict'), { status: 409 });
  }), /synthetic version conflict/);
  assert.equal(await outcomeRow(input.cardId), undefined);
});

test('비교 칸에 이름·번호·모르는 칸은 DB가 거절한다 (ST-M12-18)', async () => {
  const insert = async (fields) => admin.query(`
    UPDATE crm.action_cards SET outcome = 'accepted_as_is', outcome_actor = 'owner', outcome_decided_at = now(),
      outcome_seen_version = 1, outcome_initial_fields = $3, outcome_seen_fields = $3, outcome_final_fields = $3,
      outcome_edited_fields = '{}', outcome_edited_vs_initial = '{}', outcome_final_ref = $4
    WHERE shop_id = $1 AND id = $2`,
  [shop, (await newCard()).cardId, JSON.stringify(fields), { kind: 'appointment', id: randomUUID() }]);
  const bad = [
    { ...v1, name: 'Synthetic Name' },
    { ...v1, customer: { ...customer, name: 'Synthetic Name' } },
    { ...v1, customer: { kind: 'candidate', phone: '010-0000-0000' } },
    { ...v1, customer: { kind: 'customer', customerId: '010-0000-0000' } },
    { ...v1, date: '내일' },
    { ...v1, time: '3시' },
    { ...v1, durationMin: 0 },
    { ...v1, menuId: '아무 메뉴' },
    { customer, date: null, time: null, durationMin: null }, // 칸이 빠짐
  ];
  for (const fields of bad) await assert.rejects(insert(fields), { code: '23514' }, JSON.stringify(fields));
  await insert(v1); // 정상 값은 들어간다
});

test('수락만 값 넷을 갖고, 그대로/고쳐서와 고친 칸이 어긋나면 거절한다', async () => {
  const set = async (sql, params = [], card = {}) => admin.query(
    `UPDATE crm.action_cards SET ${sql} WHERE shop_id = $1 AND id = $2`, [shop, (await newCard(card)).cardId, ...params]);
  await assert.rejects(set("outcome = 'accepted_as_is', outcome_actor = 'owner', outcome_decided_at = now()"), { code: '23514' });
  await assert.rejects(set("outcome = 'dismissed', outcome_actor = 'owner', outcome_decided_at = now(), outcome_seen_version = 1"),
    { code: '23514' });
  await assert.rejects(set(`outcome = 'accepted_as_is', outcome_actor = 'owner', outcome_decided_at = now(), outcome_seen_version = 1,
      outcome_initial_fields = $3, outcome_seen_fields = $3, outcome_final_fields = $3, outcome_edited_fields = '{menu}',
      outcome_edited_vs_initial = '{}', outcome_final_ref = $4`, [JSON.stringify(v1), { kind: 'appointment', id: randomUUID() }]),
  { code: '23514' });
  await assert.rejects(set("outcome = 'expired', outcome_actor = 'system', outcome_decided_at = now()", [], { withContact: true }),
    { code: '23514' }, '받은 연락 카드는 채널이 있어야 한다');
  await assert.rejects(set("outcome = 'expired', outcome_actor = 'system', outcome_decided_at = now()", [],
    { kind: 'follow_up' }).catch((e) => { throw e; }), { code: '23514' }, '후속 조치 카드는 결과를 갖지 않는다');
});

test('다른 매장의 결과는 보이지 않고, 다른 매장 이름으로 남길 수 없다', async () => {
  const input = await accepted();
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  const { rows } = await database.withShop(otherShop, (tx) => tx.query('SELECT card_id FROM crm.card_outcomes WHERE card_id = $1', [input.cardId]));
  assert.equal(rows.length, 0);
  const foreign = await accepted();
  await assert.rejects(database.withShop(shop, (tx) => recordCardOutcome(tx, otherShop, foreign)));
});

test('수락 위치는 웹·앱·폰 알림 셋 중 하나이고, 수락 사건에만 붙는다 (D-135)', async () => {
  const insert = (eventType, surface) => admin.query(`
    INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, accept_surface)
    VALUES ($1, $2, $3, 'as_is', 'owner', $4)`, [shop, randomUUID(), eventType, surface]);
  await assert.rejects(insert('card.accepted', 'kakao'), { code: '23514' });
  await assert.rejects(insert('card.dismissed', 'web'), { code: '23514' });
  for (const surface of ['web', 'app', 'notification']) await insert('card.accepted', surface);
});

test('결과만 남기는 UPDATE는 카드 판을 올리지 않는다 — 수락이 돌려준 판이 최종 판 (#296)', async () => {
  const input = await accepted();
  const before = (await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [input.cardId])).rows[0].version;
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  const after = (await admin.query('SELECT version FROM crm.action_cards WHERE id = $1', [input.cardId])).rows[0].version;
  assert.equal(after, before);
  // 카드 내용이 바뀌면 전처럼 판이 오른다.
  const { rows: [edited] } = await admin.query(
    `UPDATE crm.action_cards SET payload = payload || '{"summary": "합성 카드 2"}' WHERE id = $1 RETURNING version`, [input.cardId]);
  assert.equal(edited.version, before + 1);
});

test('시스템이 만료로 닫은 카드에는 배경 작업이 같은 결과(만료)를 남긴다 — 다른 결과는 안 된다 (#296)', async () => {
  const { cardId } = await newCard();
  await admin.query(`UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'expired', resolved_at = now() WHERE id = $1`, [cardId]);
  const asSystem = async (outcome) => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE bv_system');
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
      const result = await recordCardOutcome(admin, shop, { outcome, cardId, cardKind: 'booking', actor: 'system' });
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  await assert.rejects(asSystem('superseded'), /row-level security/);
  assert.deepEqual(await asSystem('expired'), { outcome: 'expired', editedFields: [] });
  assert.equal((await outcomeRow(cardId)).outcome, 'expired');
});
