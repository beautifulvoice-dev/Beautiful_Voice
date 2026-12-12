// 052(초대·원장 동의 → shop_member 칸 + event_log) — 051까지 올린 빈 임시 DB에 합성 초대 4종·동의 2종을 넣고 052를 적용한다.
// 살아 있는 초대·쓴 초대 해시가 원장 자리 칸으로, 지난 초대·동의가 영구 줄로 옮겨지는지 본다. 합성 데이터만(절대 규칙 8).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Client } = require('pg');

const dir = join(__dirname, '..', 'db', 'migrations');
const MIGRATION = '052-invite-consent-into-member.sql';
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const created = [];
const [openShop, linkedShop] = [randomUUID(), randomUUID()];
const [openOwner, linkedOwner] = [randomUUID(), randomUUID()];
const hex = (byte) => byte.repeat(32);

before(async () => {
  assert.ok(process.env.DATABASE_MIGRATION_URL);
  await admin.connect();
});

after(async () => {
  for (const { client, name } of created) {
    await client.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  }
  await admin.end();
});

async function databaseBefore052() {
  const name = `bv_mig052_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.DATABASE_MIGRATION_URL);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  created.push({ client, name });
  await client.query('CREATE SCHEMA IF NOT EXISTS crm');
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < MIGRATION).sort()) {
    await client.query(await readFile(join(dir, file), 'utf8'));
  }
  return client;
}

test('052: 살아 있는 초대·쓴 초대 해시는 원장 자리 칸으로, 지난 초대·동의는 영구 줄로 옮긴다', async () => {
  const client = await databaseBefore052();
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic open'), ($2, 'Synthetic linked')", [openShop, linkedShop]);
  await client.query('INSERT INTO crm.shop_member (shop_id, user_id, kakao_user_id) VALUES ($1, $2, NULL), ($3, $4, $5)',
    [openShop, openOwner, linkedShop, linkedOwner, '123456']);
  for (const table of ['owner_invite', 'owner_consent']) await client.query(`ALTER TABLE crm.${table} NO FORCE ROW LEVEL SECURITY`);
  // 초대 4종: 무효(열린 매장), 살아 있음(열린 매장), 쓴 초대(묶인 매장), 무효(묶인 매장).
  await client.query(`INSERT INTO crm.owner_invite (shop_id, token_hash, expires_at, revoked_at, used_at) VALUES
    ($1, decode($3, 'hex'), now() + interval '7 days', now(), NULL),
    ($1, decode($4, 'hex'), now() + interval '7 days', NULL, NULL),
    ($2, decode($5, 'hex'), now() + interval '7 days', NULL, now()),
    ($2, decode($6, 'hex'), now() + interval '7 days', now(), NULL)`, [openShop, linkedShop, hex('01'), hex('02'), hex('03'), hex('04')]);
  // 동의 2종: 운영자가 받은 동의(열린 매장), 원장이 직접 한 동의(묶인 매장).
  await client.query(`INSERT INTO crm.owner_consent (user_id, version, consent_text, source) VALUES
    ($1, 'synthetic-v1', '합성 동의 문구', 'operator'), ($2, 'synthetic-v1', '합성 동의 문구', 'online')`, [openOwner, linkedOwner]);

  await client.query('BEGIN');
  await client.query(await readFile(join(dir, MIGRATION), 'utf8'));
  await client.query('COMMIT');

  const { rows: seats } = await client.query(`SELECT shop_id, encode(invite_token_hash, 'hex') AS hash FROM crm.shop_member ORDER BY shop_id = $1 DESC`, [openShop]);
  assert.deepEqual(seats, [{ shop_id: openShop, hash: hex('02') }, { shop_id: linkedShop, hash: hex('03') }]);
  const { rows: events } = await client.query(`
    SELECT shop_id = $1 AS open, event_type, result_code, actor, detail->>'version' AS version, expires_at
      FROM crm.event_log ORDER BY event_type, shop_id = $1 DESC, result_code`, [openShop]);
  assert.deepEqual(events, [
    { open: true, event_type: 'owner_consent', result_code: 'accepted', actor: 'operator', version: 'synthetic-v1', expires_at: null },
    { open: false, event_type: 'owner_consent', result_code: 'accepted', actor: 'owner', version: 'synthetic-v1', expires_at: null },
    { open: true, event_type: 'owner_invite', result_code: 'revoked', actor: 'operator', version: null, expires_at: null },
    { open: false, event_type: 'owner_invite', result_code: 'revoked', actor: 'operator', version: null, expires_at: null },
    { open: false, event_type: 'owner_invite', result_code: 'used', actor: 'owner', version: null, expires_at: null },
  ]);
  assert.deepEqual((await client.query("SELECT to_regclass('crm.owner_invite') AS a, to_regclass('crm.owner_consent') AS b")).rows, [{ a: null, b: null }]);
});
