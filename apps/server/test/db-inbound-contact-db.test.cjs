require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// DB 정리 3단계(049): 받은 연락 원본. 합성 매장·번호·글만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Contact shop'), ($2, 'Contact other shop')", shops);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['inbound_contact', 'owner_session']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const insert = (client, shopId, values = {}) => {
  const row = {
    client_contact_id: randomUUID(), channel: 'sms', occurred_at: '2026-12-10T05:00:00Z',
    counterpart_phone: '01000000000', file_key: null, duration_ms: null, raw_text: '내일 3시 예약 가능할까요', ...values,
  };
  return client.query(
    `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms, raw_text)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [shopId, row.client_contact_id, row.channel, row.occurred_at, row.counterpart_phone, row.file_key, row.duration_ms, row.raw_text],
  ).then((r) => r.rows[0]);
};

test('앱 서버는 원본을 넣고 전사·정리·상태만 고친다 — 고치면 version이 오른다', async () => {
  await database.withShop(shop, async (client) => {
    const created = await insert(client, shop, { channel: 'voice', file_key: 'shops/test/audio-1.m4a', duration_ms: 42000, raw_text: null, counterpart_phone: null });
    assert.equal(created.status, 'received');
    assert.equal(created.version, 1);
    const { rows: [updated] } = await client.query(
      `UPDATE crm.inbound_contact SET transcript = '합성 전사', structured = '{"intent":"booking"}', status = 'structured'
       WHERE id = $1 RETURNING version, transcript, status`, [created.id]);
    assert.deepEqual(updated, { version: 2, transcript: '합성 전사', status: 'structured' });
  });
});

test('원본 칸은 앱 서버도 관리 역할도 못 바꾸고, 앱 서버는 지우지도 못한다(절대 규칙 6)', async () => {
  const created = await database.withShop(shop, (client) => insert(client, shop));
  await assert.rejects(
    database.withShop(shop, (client) => client.query("UPDATE crm.inbound_contact SET raw_text = '바꾼 글' WHERE id = $1", [created.id])),
    { code: '42501' }, '칸 권한이 없다');
  await assert.rejects(
    database.withShop(shop, (client) => client.query('DELETE FROM crm.inbound_contact WHERE id = $1', [created.id])),
    { code: '42501' });
  await assert.rejects(
    admin.query("UPDATE crm.inbound_contact SET counterpart_phone = '01099999999' WHERE id = $1", [created.id]),
    { code: '23514', constraint: 'inbound_contact_original_final' }, '권한이 있어도 트리거가 막는다');
});

test('같은 매장에서 같은 앱 연락 ID가 다시 오면 중복으로 거절한다 — 다른 매장은 따로', async () => {
  const clientContactId = randomUUID();
  await database.withShop(shop, (client) => insert(client, shop, { client_contact_id: clientContactId }));
  await assert.rejects(
    database.withShop(shop, (client) => insert(client, shop, { client_contact_id: clientContactId })),
    { code: '23505' });
  await database.withShop(otherShop, (client) => insert(client, otherShop, { client_contact_id: clientContactId }));
});

test('다른 매장의 연락은 보이지 않고, 다른 매장 ID로 넣을 수도 없다', async () => {
  const mine = await database.withShop(shop, (client) => insert(client, shop));
  await database.withShop(otherShop, async (client) => {
    assert.equal((await client.query('SELECT 1 FROM crm.inbound_contact WHERE id = $1', [mine.id])).rowCount, 0);
    await assert.rejects(insert(client, shop), { code: '42501' });
  });
});

test('본문 없는 연락, 파일 없는 원장 녹음, 받지 않는 채널은 거절한다', async () => {
  await database.withShop(shop, async (client) => {
    for (const [values, constraint] of [
      [{ raw_text: null }, 'inbound_contact_has_body'],
      [{ channel: 'voice', raw_text: '녹음 요약만' }, 'inbound_contact_audio_has_file'],
    ]) {
      await client.query('SAVEPOINT s');
      await assert.rejects(insert(client, shop, values), { code: '23514', constraint });
      await client.query('ROLLBACK TO SAVEPOINT s');
    }
    await client.query('SAVEPOINT s');
    await assert.rejects(insert(client, shop, { channel: 'web_manual' }), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT s');
  });
});

test('세션은 같은 매장 기기만 가리킨다', async () => {
  const otherSession = await database.createOwnerSession({ userId: randomUUID(), shopId: otherShop }, 'app');
  await assert.rejects(
    admin.query(
      `INSERT INTO crm.inbound_contact (shop_id, session_id, client_contact_id, channel, occurred_at, raw_text)
       VALUES ($1, $2, 'x', 'sms', now(), '합성')`, [shop, otherSession.sessionId]),
    { code: '23503' });
});

test('AI는 읽기만, 운영자는 처리 상태만 보고 번호·본문은 못 본다', async () => {
  await database.withShop(shop, (client) => insert(client, shop));
  for (const [role, sql, code] of [
    ['bv_ai_executor', "UPDATE crm.inbound_contact SET status = 'ignored'", '42501'],
    ['bv_ai_executor', "INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text) VALUES ($1, 'ai', 'sms', now(), '합성')", '42501'],
    ['bv_ops', 'SELECT raw_text FROM crm.inbound_contact', '42501'],
    ['bv_ops', 'SELECT counterpart_phone FROM crm.inbound_contact', '42501'],
  ]) {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shop]);
      await assert.rejects(admin.query(sql, sql.includes('$1') ? [shop] : []), { code }, `${role}: ${sql}`);
    } finally {
      await admin.query('ROLLBACK');
    }
  }
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_ops');
    const { rows } = await admin.query('SELECT status FROM crm.inbound_contact WHERE shop_id = $1', [shop]);
    assert.ok(rows.length > 0, '운영자는 처리 상태를 본다');
  } finally {
    await admin.query('ROLLBACK');
  }
});

test('전사는 처음 한 번만 채운다 — 채운 전사를 바꾸거나 지우면 23514 (절대 규칙 6)', async () => {
  await database.withShop(shop, async (client) => {
    const created = await insert(client, shop, { channel: 'voice', file_key: 'shops/test/audio-2.m4a', raw_text: null, counterpart_phone: null });
    await client.query("UPDATE crm.inbound_contact SET transcript = '첫 전사' WHERE id = $1", [created.id]);
    for (const value of ['고친 전사', null]) {
      await client.query('SAVEPOINT s');
      await assert.rejects(client.query('UPDATE crm.inbound_contact SET transcript = $2 WHERE id = $1', [created.id, value]),
        { code: '23514', constraint: 'inbound_contact_original_final' });
      await client.query('ROLLBACK TO SAVEPOINT s');
    }
  });
});

test('통화 기록은 녹음 없이 먼저 받고, 늦게 온 녹음 키를 한 번만 붙인다 (M3-R12, M10-R10)', async () => {
  await database.withShop(shop, async (client) => {
    const call = await insert(client, shop, { channel: 'call', raw_text: null, file_key: null, duration_ms: 65000 });
    assert.equal(call.file_key, null);
    const { rows: [attached] } = await client.query(
      "UPDATE crm.inbound_contact SET file_key = 'shops/test/call-1.m4a' WHERE id = $1 RETURNING file_key, version", [call.id]);
    assert.deepEqual(attached, { file_key: 'shops/test/call-1.m4a', version: 2 });
    const sms = await insert(client, shop);
    for (const [id, key] of [[call.id, 'shops/test/call-2.m4a'], [sms.id, 'shops/test/sms.m4a']]) {
      await client.query('SAVEPOINT s');
      await assert.rejects(client.query('UPDATE crm.inbound_contact SET file_key = $2 WHERE id = $1', [id, key]),
        { code: '23514', constraint: 'inbound_contact_original_final' });
      await client.query('ROLLBACK TO SAVEPOINT s');
    }
  });
});
