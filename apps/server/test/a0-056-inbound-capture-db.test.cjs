require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// v2.6.2 A0-1(056): 받은 연락 수집 칸·말소. 합성 매장·번호·글만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Capture shop'), ($2, 'Capture other shop')", shops);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    await admin.query('DELETE FROM crm.event_log WHERE shop_id = ANY($1)', [shops]).catch(() => {});
    for (const table of ['action_cards', 'inbound_contact']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const insert = (client, shopId, values = {}) => {
  const row = {
    client_contact_id: randomUUID(), channel: 'sms', occurred_at: '2026-12-10T05:00:00Z', counterpart_phone: '01000000000',
    raw_text: '내일 3시 예약 가능할까요', direction: 'inbound', transport: 'rcs', capture_path: 'rcs_store',
    is_saved_contact: false, sender_label: '합성 손님', dedupe_hmac: randomBytes(32), ...values,
  };
  return client.query(
    `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text,
       direction, transport, capture_path, is_saved_contact, sender_label, dedupe_hmac)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [shopId, row.client_contact_id, row.channel, row.occurred_at, row.counterpart_phone, row.raw_text,
      row.direction, row.transport, row.capture_path, row.is_saved_contact, row.sender_label, row.dedupe_hmac],
  ).then((r) => r.rows[0]);
};

const asSystem = async (fn) => {
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_system');
    const result = await fn(admin);
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
};
const erase = (contactId, shopId = shop, reason = 'retention.judged_72h') =>
  asSystem((c) => c.query('SELECT crm.erase_inbound_contact($1, $2, $3) AS erased', [shopId, contactId, reason]))
    .then((r) => r.rows[0].erased);

test('앱 서버는 채팅+ 발신 글을 수집 길과 함께 넣고, 판정 결과를 처리 칸에 남긴다', async () => {
  await database.withShop(shop, async (client) => {
    const created = await insert(client, shop, { direction: 'outbound' });
    assert.equal(created.direction, 'outbound');
    assert.equal(created.capture_path, 'rcs_store');
    assert.match(created.trace_id, /^[0-9a-f-]{36}$/);
    const { rows: [updated] } = await client.query(
      `UPDATE crm.inbound_contact SET status = 'context', filter_reason = 'outbound_context', judged_at = now(),
         purge_due_at = now() + interval '72 hours' WHERE id = $1 RETURNING status, filter_reason, version`, [created.id]);
    assert.deepEqual(updated, { status: 'context', filter_reason: 'outbound_context', version: 2 });
  });
});

test('거름 사유는 닫힌 상태에만, 전송 방식은 문자에만 붙는다', async () => {
  await assert.rejects(database.withShop(shop, async (client) => {
    const created = await insert(client, shop);
    await client.query("UPDATE crm.inbound_contact SET filter_reason = 'spam_regex' WHERE id = $1", [created.id]);
  }), { code: '23514', constraint: 'inbound_contact_filter_closes' });
  await assert.rejects(
    database.withShop(shop, (client) => insert(client, shop, { channel: 'kakao' })),
    { code: '23514', constraint: 'inbound_contact_transport_only_sms' });
});

test('새 원본 칸(방향·수집 길·열쇠·추적 id)은 관리 역할도 못 바꾸고, 앱 서버에는 말소 칸 권한이 없다', async () => {
  const created = await database.withShop(shop, (client) => insert(client, shop));
  for (const set of ["direction = 'outbound'", "capture_path = 'notification'", 'trace_id = gen_random_uuid()', "sender_label = '바꾼 이름'"]) {
    await assert.rejects(admin.query(`UPDATE crm.inbound_contact SET ${set} WHERE id = $1`, [created.id]),
      { code: '23514', constraint: 'inbound_contact_original_final' }, set);
  }
  await assert.rejects(
    database.withShop(shop, (client) => client.query('UPDATE crm.inbound_contact SET erased_at = now() WHERE id = $1', [created.id])),
    { code: '42501' });
});

test('같은 매장에서 같은 재전송 열쇠는 한 건 — 다른 매장은 따로', async () => {
  const key = randomBytes(32);
  await database.withShop(shop, (client) => insert(client, shop, { dedupe_hmac: key }));
  await assert.rejects(database.withShop(shop, (client) => insert(client, shop, { dedupe_hmac: key })), { code: '23505' });
  await database.withShop(otherShop, (client) => insert(client, otherShop, { dedupe_hmac: key }));
});

test('말소: 보존 작업이 본문·번호·이름을 비우고 사유만 영구 기록에 남긴다 — 그 뒤 행은 더 바뀌지 않는다', async () => {
  const created = await database.withShop(shop, (client) => insert(client, shop));
  assert.equal(await erase(created.id), true);
  const { rows: [row] } = await admin.query('SELECT * FROM crm.inbound_contact WHERE id = $1', [created.id]);
  assert.equal(row.raw_text, null);
  assert.equal(row.counterpart_phone, null);
  assert.equal(row.sender_label, null);
  assert.equal(row.status, 'failed');
  assert.equal(row.filter_reason, 'judge_failed_expired');
  assert.ok(row.erased_at);
  assert.ok(row.dedupe_hmac, '재전송을 알아볼 열쇠는 남는다');
  const { rows: logs } = await admin.query(
    "SELECT event_type, target_kind, reason_code, expires_at, detail, trace_id FROM crm.event_log WHERE shop_id = $1 AND target_id = $2",
    [shop, created.id]);
  assert.deepEqual(logs, [{ event_type: 'contact.erased', target_kind: 'contact', reason_code: 'retention.judged_72h',
    expires_at: null, detail: null, trace_id: created.trace_id }]);
  assert.equal(await erase(created.id), false, '두 번째 말소는 할 일이 없다');
  await assert.rejects(admin.query("UPDATE crm.inbound_contact SET status = 'ignored' WHERE id = $1", [created.id]),
    { code: '23514', constraint: 'inbound_contact_original_final' });
});

test('말소한 연락의 재전송(같은 열쇠)은 다시 들어오지 못한다', async () => {
  const key = randomBytes(32);
  const created = await database.withShop(shop, (client) => insert(client, shop, { dedupe_hmac: key }));
  assert.equal(await erase(created.id), true);
  await assert.rejects(database.withShop(shop, (client) => insert(client, shop, { dedupe_hmac: key })), { code: '23505' });
});

test('카드에 이어진 연락은 지우지 않는다', async () => {
  const created = await database.withShop(shop, (client) => insert(client, shop));
  await admin.query(`INSERT INTO crm.action_cards (shop_id, kind, contact_id, available_at, expires_at, payload)
    VALUES ($1, 'inquiry', $2, now(), now() + interval '1 day', $3)`,
  [shop, created.id, { summary: '합성 문의', receivedAt: new Date().toISOString() }]);
  assert.equal(await erase(created.id), false);
  const { rows: [row] } = await admin.query('SELECT raw_text, erased_at FROM crm.inbound_contact WHERE id = $1', [created.id]);
  assert.equal(row.erased_at, null);
  assert.ok(row.raw_text);
});

test('다른 매장 id로는 지우지 못하고, 보존 작업은 본문을 읽지 못한다', async () => {
  const created = await database.withShop(shop, (client) => insert(client, shop));
  assert.equal(await erase(created.id, otherShop), false);
  await assert.rejects(asSystem((c) => c.query('SELECT raw_text FROM crm.inbound_contact LIMIT 1')), { code: '42501' });
  const { rows } = await asSystem((c) => c.query('SELECT id FROM crm.inbound_contact WHERE id = $1 AND erased_at IS NULL', [created.id]));
  assert.equal(rows.length, 1, '말소 대상은 매장 범위 없이 찾는다');
  await assert.rejects(erase(created.id, shop, 'Bad Reason'), { code: '22023' });
});
