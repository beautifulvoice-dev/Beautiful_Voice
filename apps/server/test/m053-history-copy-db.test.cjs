// 053(예약 이력·지갑 고친 내역 → event_log) — 052까지 올린 빈 임시 DB에 합성 데이터를 넣고 053을 한 트랜잭션으로 적용한다.
// 옮긴 줄 수·판·값 바뀜(value_changed)과, 옮긴 뒤 되돌리기 판정(첫 판 스냅샷)·차감취소 판정이 그대로인지 본다. 합성 데이터만(절대 규칙 8).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Client } = require('pg');

const dir = join(__dirname, '..', 'db', 'migrations');
const MIGRATION = '053-history-into-event-log.sql';
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const created = [];
const shop = randomUUID();
const customer = randomUUID();
const appointment = randomUUID();
const [memoOnly, amountChanged] = [randomUUID(), randomUUID()];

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

async function databaseBefore053() {
  const name = `bv_mig053_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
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

async function seed(client) {
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic 053 shop')", [shop]);
  await client.query("SELECT set_config('app.shop_id', $1, false)", [shop]);
  await client.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1, $2, '합성 손님', 'web_manual')", [customer, shop]);
  // 예약 3판: 만들기 → 메모 고치기 → 취소(트리거가 옛 이력 표에 쓴다).
  await client.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, now() + interval '1 day', 60, 'web_manual')`, [appointment, shop, customer]);
  await client.query("UPDATE crm.appointment SET memo = '합성 메모' WHERE id = $1", [appointment]);
  await client.query("UPDATE crm.appointment SET status = 'cancelled' WHERE id = $1", [appointment]);
  // 지갑 거래 두 건과 고친 내역: 메모만(값 그대로) / 금액.
  for (const id of [memoOnly, amountChanged]) {
    await client.query(`INSERT INTO crm.wallet_entry (id, shop_id, customer_id, unit_type, label, signed_delta)
      VALUES ($1, $2, $3, 'amount', 'payment', 1000)`, [id, shop, customer]);
  }
  await client.query(`INSERT INTO crm.wallet_entry_revision (shop_id, entry_id, seq, kind, before_json, after_json, actor_id) VALUES
    ($1, $2, 1, 'edit', '{"memo":"a","signed_delta":1000,"version":1}', '{"memo":"b","signed_delta":1000,"version":2}', $4),
    ($1, $3, 1, 'edit', '{"memo":"a","signed_delta":1000,"version":1}', '{"memo":"a","signed_delta":900,"version":2}', $4)`,
  [shop, memoOnly, amountChanged, randomUUID()]);
}

async function apply053(client) {
  await client.query('BEGIN');
  try {
    await client.query(await readFile(join(dir, MIGRATION), 'utf8'));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

test('053: 예약 이력 3판과 지갑 내역 2줄을 판·값 바뀜 그대로 영구 줄로 옮기고, 옮긴 뒤에도 이력이 이어 쌓인다', async () => {
  const client = await databaseBefore053();
  await seed(client);
  await apply053(client);

  const { rows: history } = await client.query(`
    SELECT (detail->>'version')::integer AS version, result_code, detail->'before'->>'memo' AS before_memo, expires_at
      FROM crm.event_log WHERE event_type = 'appointment_history' AND target_id = $1 ORDER BY 1`, [appointment]);
  assert.deepEqual(history, [
    { version: 1, result_code: 'created', before_memo: null, expires_at: null },
    { version: 2, result_code: 'updated', before_memo: null, expires_at: null },
    { version: 3, result_code: 'status_changed', before_memo: '합성 메모', expires_at: null },
  ]);
  const { rows: revisions } = await client.query(`
    SELECT target_id, value_changed, expires_at FROM crm.event_log WHERE event_type = 'wallet_revision' ORDER BY value_changed`);
  assert.deepEqual(revisions, [
    { target_id: memoOnly, value_changed: false, expires_at: null },
    { target_id: amountChanged, value_changed: true, expires_at: null },
  ]);
  assert.deepEqual((await client.query("SELECT to_regclass('crm.appointment_m1_event') AS a, to_regclass('crm.wallet_entry_revision') AS b")).rows,
    [{ a: null, b: null }]);

  // 되돌리기 판정이 읽는 첫 판 스냅샷과 상태 바뀜 표시가 그대로 보인다.
  const { rows: [first] } = await client.query(`
    SELECT e.detail->'after'->>'status' AS status FROM crm.event_log e
     WHERE e.shop_id = $1 AND e.event_type = 'appointment_history' AND e.target_id = $2 AND (e.detail->>'version')::integer = 1`,
  [shop, appointment]);
  assert.equal(first.status, 'scheduled');

  // 옮긴 뒤 예약을 다시 고치면 4판이 이어서 쌓인다(트리거가 event_log에 쓴다).
  await client.query("UPDATE crm.appointment SET memo = '합성 메모 2' WHERE id = $1", [appointment]);
  const { rows: [latest] } = await client.query(`
    SELECT max((detail->>'version')::integer) AS version FROM crm.event_log WHERE event_type = 'appointment_history' AND target_id = $1`,
  [appointment]);
  assert.equal(latest.version, 4);
});
