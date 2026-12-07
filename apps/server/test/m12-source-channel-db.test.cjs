// 033(M12-F3 출처 10종) — 032까지 올린 빈 임시 DB에 합성 데이터를 넣고 033을 한 트랜잭션으로 적용한다.
// 예약·고객·기록·차단의 출처가 crm.source_channel 하나로 모이고, 옛 값이 새 값으로 옮겨지는지 본다. 합성 데이터만(절대 규칙 8).
// 코드 상수 = DB 도메인 확인은 b8-action-log-db.test.cjs에 있다.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Client } = require('pg');
const { SOURCE_CHANNELS } = require('../dist/common/source-channel.js');

const dir = join(__dirname, '..', 'db', 'migrations');
const MIGRATION = '033-m12-source-channel.sql';
const TABLES = ['customer', 'customer_notes', 'calendar_block', 'appointment_m1'];
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const created = [];
const [shopA, shopB] = [randomUUID(), randomUUID()];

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

/** 033 바로 앞까지 적용한 새 DB. 033은 각 테스트가 apply033으로 적용한다. */
async function databaseBefore033() {
  const name = `bv_mig033_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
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
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic shop A'), ($2, 'Synthetic shop B')", [shopA, shopB]);
  return client;
}

async function apply033(client) {
  await client.query('BEGIN');
  try {
    await client.query(await readFile(join(dir, MIGRATION), 'utf8'));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** bv_app 역할 + 매장 범위로 fn을 실행하고 되돌린다. */
async function asApp(client, shopId, fn) {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL ROLE bv_app');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

async function addCustomer(client, shopId, source) {
  const { rows: [row] } = await client.query(
    "INSERT INTO crm.customer (shop_id, name, created_source) VALUES ($1, 'Synthetic customer', $2) RETURNING id", [shopId, source]);
  return row.id;
}

// 표마다 출처 말고 꼭 필요한 칸만 넣는다. source가 undefined면 출처 칸을 빼고 넣는다.
const ROWS = {
  customer: { columns: 'shop_id, name', values: "$1, 'Synthetic customer'", needsCustomer: false },
  customer_notes: { columns: 'shop_id, customer_id, content', values: "$1, $2, 'Synthetic note'", needsCustomer: true },
  calendar_block: { columns: 'shop_id, start_at, end_at, all_staff', values: "$1, '2026-12-01T01:00:00Z', '2026-12-01T02:00:00Z', true", needsCustomer: false },
  appointment_m1: { columns: 'shop_id, customer_id, start_at, duration_min', values: "$1, $2, '2026-12-01T03:00:00Z', 30", needsCustomer: true },
};
function insertRow(client, table, shopId, customerId, source) {
  const { columns, values, needsCustomer } = ROWS[table];
  const params = needsCustomer ? [shopId, customerId] : [shopId];
  if (source === undefined) return client.query(`INSERT INTO crm.${table} (${columns}) VALUES (${values})`, params);
  return client.query(
    `INSERT INTO crm.${table} (${columns}, created_source) VALUES (${values}, $${params.length + 1})`, [...params, source]);
}

const historyCount = async (client) => Number((await client.query('SELECT count(*) FROM crm.appointment_m1_event')).rows[0].count);

test('T1·T8: 있던 예약은 모든 매장에서 web_manual — version·수정 시각·이력 행은 그대로', async () => {
  const client = await databaseBefore033();
  const [customerA, customerB] = [await addCustomer(client, shopA, 'manual'), await addCustomer(client, shopB, 'manual')];
  const { rows: made } = await client.query(`INSERT INTO crm.appointment_m1 (shop_id, customer_id, start_at, duration_min, status)
    VALUES ($1, $2, '2026-12-01T05:00:00Z', 60, 'scheduled'), ($1, $2, '2026-12-01T07:00:00Z', 30, 'completed'),
           ($3, $4, '2026-12-01T05:00:00Z', 60, 'scheduled') RETURNING id`, [shopA, customerA, shopB, customerB]);
  await client.query("UPDATE crm.appointment_m1 SET memo = 'synthetic memo' WHERE id = $1", [made[0].id]); // version 2
  const snapshot = 'SELECT id, shop_id, status, version, updated_at FROM crm.appointment_m1 ORDER BY id';
  const beforeRows = (await client.query(snapshot)).rows;
  const beforeHistory = await historyCount(client);

  await apply033(client);

  assert.deepEqual((await client.query(snapshot)).rows, beforeRows);
  assert.equal(await historyCount(client), beforeHistory, '033이 이력 행을 만들지 않는다');
  const { rows } = await client.query('SELECT shop_id, created_source FROM crm.appointment_m1 ORDER BY shop_id');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.created_source === 'web_manual'), '다른 매장 예약도 함께 옮겨진다');
  assert.deepEqual(new Set(rows.map((r) => r.shop_id)), new Set([shopA, shopB]));
  assert.ok(beforeRows.some((r) => r.version === 2));
});

test('T2·T8: 고객·기록·차단 옛 값은 새 값으로, 모든 매장에서 — 고객 version·수정 시각은 그대로', async () => {
  const client = await databaseBefore033();
  const customers = {};
  for (const shopId of [shopA, shopB]) {
    for (const old of ['manual', 'voice_task', 'onboarding', 'csv_import']) customers[`${shopId}:${old}`] = await addCustomer(client, shopId, old);
    const owner = customers[`${shopId}:manual`];
    for (const old of ['manual', 'voice_task', 'csv_import', 'migrated']) {
      await client.query('INSERT INTO crm.customer_notes (shop_id, customer_id, content, created_source) VALUES ($1, $2, $3, $3)', [shopId, owner, old]);
    }
    for (const old of ['manual', 'voice_task']) {
      await client.query(`INSERT INTO crm.calendar_block (shop_id, start_at, end_at, all_staff, memo, created_source)
        VALUES ($1, '2026-12-01T01:00:00Z', '2026-12-01T02:00:00Z', true, $2, $2)`, [shopId, old]);
    }
  }
  await client.query("UPDATE crm.customer SET name = 'Synthetic renamed' WHERE id = $1", [customers[`${shopA}:voice_task`]]); // version 2
  const versions = 'SELECT id, version, updated_at FROM crm.customer ORDER BY id';
  const beforeVersions = (await client.query(versions)).rows;

  await apply033(client);

  assert.deepEqual((await client.query(versions)).rows, beforeVersions);
  for (const shopId of [shopA, shopB]) {
    const { rows: c } = await client.query('SELECT id, created_source FROM crm.customer WHERE shop_id = $1', [shopId]);
    const sourceOf = Object.fromEntries(c.map((r) => [r.id, r.created_source]));
    assert.deepEqual(['manual', 'voice_task', 'onboarding', 'csv_import'].map((old) => sourceOf[customers[`${shopId}:${old}`]]),
      ['web_manual', 'voice', 'onboarding', 'csv'], `고객 ${shopId === shopA ? 'A' : 'B'}`);
    const { rows: notes } = await client.query('SELECT content, created_source FROM crm.customer_notes WHERE shop_id = $1 ORDER BY content', [shopId]);
    assert.deepEqual(notes.map((n) => [n.content, n.created_source]),
      [['csv_import', 'csv'], ['manual', 'web_manual'], ['migrated', 'web_manual'], ['voice_task', 'voice']]);
    const { rows: blocks } = await client.query('SELECT memo, created_source FROM crm.calendar_block WHERE shop_id = $1 ORDER BY memo', [shopId]);
    assert.deepEqual(blocks.map((b) => [b.memo, b.created_source]), [['manual', 'web_manual'], ['voice_task', 'voice']]);
  }
});

test('T3·T5: bv_app이 네 표 모두 10개 값 각각을 넣을 수 있다(카카오·네이버 톡톡은 자리만이지만 DB는 받는다)', async () => {
  const client = await databaseBefore033();
  await apply033(client);
  await asApp(client, shopA, async () => {
    const customerId = await addCustomer(client, shopA, 'web_manual');
    for (const table of TABLES) {
      for (const source of SOURCE_CHANNELS) await insertRow(client, table, shopA, customerId, source);
      const { rows } = await client.query(`SELECT DISTINCT created_source FROM crm.${table} WHERE shop_id = $1`, [shopA]);
      assert.deepEqual(rows.map((r) => r.created_source).sort(), [...SOURCE_CHANNELS].sort(), table);
    }
  });
});

test('T4·T6: 옛 값·모르는 값은 23514, 출처를 빼면 23502 — 네 표 모두(기본값 없음)', async () => {
  const client = await databaseBefore033();
  await apply033(client);
  const customerId = await addCustomer(client, shopA, 'web_manual');
  for (const table of TABLES) {
    for (const bad of ['manual', 'csv_import', 'web', 'email']) {
      await assert.rejects(insertRow(client, table, shopA, customerId, bad), { code: '23514' }, `${table} ${bad}`);
    }
    await assert.rejects(insertRow(client, table, shopA, customerId, undefined), { code: '23502' }, `${table} 출처 없음`);
  }
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'crm' AND column_name = 'created_source' AND table_name::text = ANY($1::text[]) AND column_default IS NOT NULL`, [TABLES]);
  assert.deepEqual(rows, [], '네 표 모두 기본값이 없다');
});

test('T7: 출처는 만든 뒤 바꿀 수 없다 — bv_app의 created_source UPDATE는 42501', async () => {
  const client = await databaseBefore033();
  await apply033(client);
  for (const table of TABLES) {
    await asApp(client, shopA, async () => {
      await assert.rejects(client.query(`UPDATE crm.${table} SET created_source = 'sms' WHERE shop_id = $1`, [shopA]), { code: '42501' }, table);
    });
  }
});

test('033은 모르는 옛 값이 있으면 통째로 실패한다(ELSE 없는 매핑)', async () => {
  const client = await databaseBefore033();
  await addCustomer(client, shopA, 'manual');
  // 016 CHECK를 잠시 풀어 모르는 값을 만든다 — 실제 DB에 이런 값이 생긴 경우를 흉내 낸다.
  await client.query('ALTER TABLE crm.customer DROP CONSTRAINT customer_created_source_check');
  await client.query("INSERT INTO crm.customer (shop_id, name, created_source) VALUES ($1, 'Synthetic unknown', 'legacy_unknown')", [shopA]);
  await client.query(`ALTER TABLE crm.customer ADD CONSTRAINT customer_created_source_check
    CHECK (created_source IN ('manual', 'voice_task', 'onboarding', 'csv_import', 'legacy_unknown'))`);
  await assert.rejects(apply033(client), { code: '23502' });
  const { rows: [column] } = await client.query(
    "SELECT domain_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'customer' AND column_name = 'created_source'");
  assert.equal(column.domain_name, null, '되돌려져 옛 칸 그대로');
});

// 033 되돌리기(db/rollback/033-…down.sql) — 새 API가 뜨지 않으면 옛 API로 돌아가기 위해 손으로 실행한다(deploy/README 4절, #197 리뷰).
const DOWN = join(__dirname, '..', 'db', 'rollback', '033-m12-source-channel.down.sql');

async function apply033Down(client) {
  await client.query('BEGIN');
  try {
    await client.query(await readFile(DOWN, 'utf8'));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** migrate.cjs처럼 033까지 적용했다는 기록을 남긴다(되돌리기가 이 기록을 지운다). */
async function recordApplied(client) {
  await client.query('CREATE TABLE IF NOT EXISTS crm.schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  await client.query('INSERT INTO crm.schema_migration (name) VALUES ($1)', [MIGRATION]);
}

test('되돌리기: 033 전후에 쓴 값이 옛 값으로 돌아가고, 옛 API의 쓰기 4종이 다시 되며, 033을 다시 올릴 수 있다', async () => {
  const client = await databaseBefore033();
  const legacy = {};
  for (const old of ['manual', 'voice_task', 'onboarding', 'csv_import']) legacy[old] = await addCustomer(client, shopA, old);
  await apply033(client);
  await recordApplied(client);
  // 033 뒤 새 API가 쓴 행(웹·앱 손 입력, 장부)
  const appCustomer = await addCustomer(client, shopA, 'app_manual');
  const csvCustomer = await addCustomer(client, shopA, 'csv');
  await insertRow(client, 'customer_notes', shopA, appCustomer, 'app_manual');
  await insertRow(client, 'calendar_block', shopA, null, 'web_manual');
  await insertRow(client, 'appointment_m1', shopA, appCustomer, 'app_manual');
  const versions = 'SELECT id, version, updated_at FROM crm.customer ORDER BY id';
  const beforeVersions = (await client.query(versions)).rows;

  await apply033Down(client);

  assert.deepEqual((await client.query(versions)).rows, beforeVersions, '되돌리기는 version·수정 시각을 바꾸지 않는다');
  const { rows: c } = await client.query('SELECT id, created_source FROM crm.customer WHERE shop_id = $1', [shopA]);
  const sourceOf = Object.fromEntries(c.map((r) => [r.id, r.created_source]));
  assert.deepEqual(
    [...Object.values(legacy), appCustomer, csvCustomer].map((id) => sourceOf[id]),
    ['manual', 'voice_task', 'onboarding', 'csv_import', 'manual', 'csv_import']);
  assert.deepEqual((await client.query('SELECT created_source FROM crm.customer_notes')).rows, [{ created_source: 'manual' }]);
  assert.deepEqual((await client.query('SELECT created_source FROM crm.calendar_block')).rows, [{ created_source: 'manual' }]);
  const { rows: column } = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'appointment_m1' AND column_name = 'created_source'");
  assert.equal(column.length, 0, '예약 출처 칸이 없다');
  assert.equal((await client.query('SELECT 1 FROM crm.schema_migration WHERE name = $1', [MIGRATION])).rowCount, 0);

  // 옛 API처럼 쓴다: 고객은 manual, 기록·차단·예약은 출처 없이(기본값).
  await asApp(client, shopA, async () => {
    const id = await addCustomer(client, shopA, 'manual');
    await insertRow(client, 'customer_notes', shopA, id, undefined);
    await insertRow(client, 'calendar_block', shopA, null, undefined);
    await insertRow(client, 'appointment_m1', shopA, id, undefined);
  });
  await assert.rejects(addCustomer(client, shopA, 'web_manual'), { code: '23514' }, '새 값은 옛 CHECK에 막힌다');
  await asApp(client, shopA, async () => {
    await assert.rejects(insertRow(client, 'calendar_block', shopA, null, 'manual'), { code: '42501' }, '차단 출처 쓰기 권한도 되돌린다');
  });

  await apply033(client); // 고친 뒤 다시 올릴 수 있다
  assert.equal((await client.query('SELECT created_source FROM crm.appointment_m1')).rows[0].created_source, 'web_manual');
});

test('되돌리기는 옛 코드가 받지 못하는 값이 있으면 통째로 실패한다(ELSE 없는 매핑)', async () => {
  const client = await databaseBefore033();
  await apply033(client);
  await recordApplied(client);
  await addCustomer(client, shopA, 'sms');
  await assert.rejects(apply033Down(client), { code: '23502' });
  const { rows: [column] } = await client.query(
    "SELECT domain_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'customer' AND column_name = 'created_source'");
  assert.equal(column.domain_name, 'source_channel', '아무것도 바뀌지 않았다');
});
