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
    for (const table of ['card_outcomes', 'action_logs', 'shop_settings']) {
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
const accepted = (input) => ({
  outcome: 'accepted', cardId: randomUUID(), cardKind: 'booking', actor: 'owner', contactId: randomUUID(), channel: 'sms',
  seenVersion: 1, initial: v1, seen: v1, final: v1, finalRef: { kind: 'appointment', id: randomUUID(), version: 1 },
  acceptSurface: 'web', ...input,
});
const outcomeRow = (cardId) => admin.query('SELECT * FROM crm.card_outcomes WHERE shop_id = $1 AND card_id = $2', [shop, cardId])
  .then((r) => r.rows[0]);

test('1판 14시 → 2판 15시, 2판을 보고 15시로 수락: 본 판 기준 그대로, 처음 제안 기준 시각 고침 — 값 넷이 남고 처음 제안은 안 덮인다 (ST-M12-5·25)', async () => {
  const v2 = { ...v1, time: '15:00' };
  const input = accepted({ seenVersion: 2, seen: v2, final: v2, acceptSurface: 'notification', elapsedMs: 42000 });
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

  // 같은 트랜잭션에서 행동 기록도 남는다. trace는 받은 연락 ID.
  const { rows: [event] } = await admin.query(`
    SELECT event_type, result_code, actor, target_id, before_ref, after_ref, accept_surface, elapsed_ms FROM crm.action_logs
    WHERE shop_id = $1 AND trace_id = $2`, [shop, input.contactId]);
  assert.deepEqual(event, {
    event_type: 'card.accepted', result_code: 'as_is', actor: 'owner', target_id: input.cardId,
    before_ref: { kind: 'action_card', id: input.cardId, version: 2 }, after_ref: input.finalRef,
    accept_surface: 'notification', elapsed_ms: 42000, // D-135: 어디서 수락했는지와 걸린 시간
  });
});

test('값이 있던 메뉴를 바꿔 수락하면 고쳐서 수락, 빈 메뉴를 채우면 그대로 (AC-M12-11·12)', async () => {
  const edited = accepted({ final: { ...v1, menuId: menuB } });
  const emptyMenu = { ...v1, menuId: null };
  const filled = accepted({ initial: emptyMenu, seen: emptyMenu, final: v1 });
  await database.withShop(shop, async (tx) => {
    assert.deepEqual(await recordCardOutcome(tx, shop, edited), { outcome: 'accepted_edited', editedFields: ['menu'] });
    assert.deepEqual(await recordCardOutcome(tx, shop, filled), { outcome: 'accepted_as_is', editedFields: [] });
  });
  assert.equal((await outcomeRow(edited.cardId)).outcome, 'accepted_edited');
});

test('치움·만료·대체는 값 없이 결과만 남는다. 원장 명령 카드는 받은 연락 없이 카드 ID가 trace다', async () => {
  const cardId = randomUUID();
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, { outcome: 'expired', cardId, cardKind: 'inquiry', actor: 'system' }));
  const row = await outcomeRow(cardId);
  assert.equal(row.outcome, 'expired');
  assert.equal(row.contact_id, null);
  assert.equal(row.seen_fields, null);
  assert.equal(row.edited_fields, null);
  const { rows } = await admin.query('SELECT event_type FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2', [shop, cardId]);
  assert.deepEqual(rows.map((r) => r.event_type), ['card.expired']);
});

test('3초 실행 취소한 치움은 결과에서 지워지고, 다른 결과는 지울 수 없다 (ST-M12-8·11)', async () => {
  const dismissed = randomUUID();
  const expired = randomUUID();
  await database.withShop(shop, async (tx) => {
    await recordCardOutcome(tx, shop, { outcome: 'dismissed', cardId: dismissed, cardKind: 'booking', actor: 'owner' });
    await recordCardOutcome(tx, shop, { outcome: 'expired', cardId: expired, cardKind: 'booking', actor: 'system' });
  });
  assert.equal(await database.withShop(shop, (tx) => undoCardDismissal(tx, shop, dismissed)), true);
  assert.equal(await outcomeRow(dismissed), undefined);
  // 앱 역할은 치움 아닌 결과를 지우지 못한다(RESTRICTIVE 정책) — 직접 지워도 0줄.
  const { rowCount } = await database.withShop(shop, (tx) => tx.query(
    'DELETE FROM crm.card_outcomes WHERE shop_id = $1 AND card_id = $2', [shop, expired]));
  assert.equal(rowCount, 0);
  assert.equal((await outcomeRow(expired)).outcome, 'expired');
});

test('1분 지난 치움은 실행 취소로도 지워지지 않는다 — 치움 숫자를 DB가 지킨다', async () => {
  const old = randomUUID();
  await database.withShop(shop, (tx) =>
    recordCardOutcome(tx, shop, { outcome: 'dismissed', cardId: old, cardKind: 'booking', actor: 'owner' }));
  await admin.query("UPDATE crm.card_outcomes SET decided_at = clock_timestamp() - interval '2 minutes' WHERE shop_id = $1 AND card_id = $2", [shop, old]);
  assert.equal(await database.withShop(shop, (tx) => undoCardDismissal(tx, shop, old)), false);
  assert.equal((await outcomeRow(old)).outcome, 'dismissed');
});

test('결과는 카드마다 하나이고 고칠 수 없다', async () => {
  const input = accepted();
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  await assert.rejects(database.withShop(shop, (tx) => recordCardOutcome(tx, shop, { ...input, outcome: 'dismissed' })),
    { code: '23505' });
  await assert.rejects(database.withShop(shop, (tx) => tx.query(
    "UPDATE crm.card_outcomes SET outcome = 'accepted_edited' WHERE shop_id = $1 AND card_id = $2", [shop, input.cardId])),
  { code: '42501' });
});

test('버전 충돌로 롤백된 수락은 결과가 남지 않는다 (ST-M12-10)', async () => {
  const input = accepted();
  await assert.rejects(database.withShop(shop, async (tx) => {
    await recordCardOutcome(tx, shop, input);
    throw Object.assign(new Error('synthetic version conflict'), { status: 409 });
  }), /synthetic version conflict/);
  assert.equal(await outcomeRow(input.cardId), undefined);
});

test('비교 칸에 이름·번호·모르는 칸은 DB가 거절한다 (ST-M12-18)', async () => {
  const insert = (fields) => admin.query(`
    INSERT INTO crm.card_outcomes (shop_id, card_id, outcome, card_kind, actor, seen_version, initial_fields, seen_fields,
      final_fields, edited_fields, edited_fields_vs_initial, final_ref)
    VALUES ($1, $2, 'accepted_as_is', 'booking', 'owner', 1, $3, $3, $3, '{}', '{}', $4)`,
  [shop, randomUUID(), JSON.stringify(fields), { kind: 'appointment', id: randomUUID() }]);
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
  const base = [shop, randomUUID()];
  await assert.rejects(admin.query(
    "INSERT INTO crm.card_outcomes (shop_id, card_id, outcome, card_kind, actor) VALUES ($1, $2, 'accepted_as_is', 'booking', 'owner')", base),
  { code: '23514' });
  await assert.rejects(admin.query(
    "INSERT INTO crm.card_outcomes (shop_id, card_id, outcome, card_kind, actor, seen_version) VALUES ($1, $2, 'dismissed', 'booking', 'owner', 1)", base),
  { code: '23514' });
  await assert.rejects(admin.query(`
    INSERT INTO crm.card_outcomes (shop_id, card_id, outcome, card_kind, actor, seen_version, initial_fields, seen_fields,
      final_fields, edited_fields, edited_fields_vs_initial, final_ref)
    VALUES ($1, $2, 'accepted_as_is', 'booking', 'owner', 1, $3, $3, $3, '{menu}', '{}', $4)`,
  [...base, JSON.stringify(v1), { kind: 'appointment', id: randomUUID() }]), { code: '23514' });
  await assert.rejects(admin.query(
    "INSERT INTO crm.card_outcomes (shop_id, card_id, outcome, card_kind, actor, contact_id) VALUES ($1, $2, 'expired', 'booking', 'system', $3)",
    [...base, randomUUID()]), { code: '23514' }, '받은 연락 카드는 채널이 있어야 한다');
});

test('다른 매장의 결과는 보이지 않고, 다른 매장 이름으로 남길 수 없다', async () => {
  const input = accepted();
  await database.withShop(shop, (tx) => recordCardOutcome(tx, shop, input));
  const { rows } = await database.withShop(otherShop, (tx) => tx.query('SELECT card_id FROM crm.card_outcomes WHERE card_id = $1', [input.cardId]));
  assert.equal(rows.length, 0);
  await assert.rejects(database.withShop(shop, (tx) => recordCardOutcome(tx, otherShop, accepted())));
});

test('수락 위치는 웹·앱·폰 알림 셋 중 하나이고, 수락 사건에만 붙는다 (D-135)', async () => {
  const insert = (eventType, surface) => admin.query(`
    INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, actor, accept_surface)
    VALUES ($1, $2, $3, 'as_is', 'owner', $4)`, [shop, randomUUID(), eventType, surface]);
  await assert.rejects(insert('card.accepted', 'kakao'), { code: '23514' });
  await assert.rejects(insert('card.dismissed', 'web'), { code: '23514' });
  for (const surface of ['web', 'app', 'notification']) await insert('card.accepted', surface);
});
