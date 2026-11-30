// 016(S2 고객 rev.3.1) — 015까지 올린 빈 임시 DB에 합성 데이터를 넣고 016을 한 트랜잭션으로 적용한다.
// 마이그레이션 계정이 DB를 만들고 bv_app 역할로 바꿀 수 있어야 한다(로컬·CI의 Compose DB 계정).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { test, before, after } = require('node:test');
const { Client } = require('pg');

const dir = join(__dirname, '..', 'db', 'migrations');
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

/** 015까지 적용한 새 DB. 016은 각 테스트가 apply016으로 적용한다. */
async function databaseAt015() {
  const name = `bv_mig016_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.DATABASE_MIGRATION_URL);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  created.push({ client, name });
  await client.query('CREATE SCHEMA IF NOT EXISTS crm');
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < '016').sort()) {
    await client.query(await readFile(join(dir, file), 'utf8'));
  }
  await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic shop A'), ($2, 'Synthetic shop B')", [shopA, shopB]);
  return client;
}

async function apply016(client) {
  await client.query('BEGIN');
  try {
    await client.query(await readFile(join(dir, '016-s2-customers-rev31.sql'), 'utf8'));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function addCustomer(client, shopId, fields = {}) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO crm.customer (id, shop_id, name, phone, address, notes, created_source)
     VALUES ($1, $2, $3, $4, $5, $6, 'manual')`,
    [id, shopId, fields.name ?? 'Synthetic customer', fields.phone ?? null, fields.address ?? null, fields.notes ?? null],
  );
  return id;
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

test('이전: 특이사항은 migrated 첫 기록, 거주지는 동네로 복사, version·수정 시각은 그대로', async () => {
  const client = await databaseAt015();
  const withNote = await addCustomer(client, shopA, { phone: '01000000001', address: ' 합성동 ', notes: ' 합성 특이사항 ' });
  const blankNote = await addCustomer(client, shopA, { phone: '01000000002', notes: '   ' });
  await client.query("UPDATE crm.customer SET name = 'Synthetic renamed' WHERE id = $1", [withNote]); // version 2
  const snapshot = 'SELECT id, version, updated_at FROM crm.customer ORDER BY id';
  const beforeRows = (await client.query(snapshot)).rows;
  const { updated_at: noteTime } = (await client.query('SELECT updated_at FROM crm.customer WHERE id = $1', [withNote])).rows[0];

  await apply016(client);

  assert.deepEqual((await client.query(snapshot)).rows, beforeRows, 'version·updated_at 그대로');
  const notes = (await client.query('SELECT customer_id, content, created_source, created_at FROM crm.customer_notes')).rows;
  assert.deepEqual(notes, [{ customer_id: withNote, content: '합성 특이사항', created_source: 'migrated', created_at: noteTime }]);
  const rows = (await client.query('SELECT id, neighborhood, sms_opt_out, address FROM crm.customer ORDER BY id')).rows;
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([byId[withNote].neighborhood, byId[withNote].address, byId[withNote].sms_opt_out], ['합성동', ' 합성동 ', false]);
  assert.equal(byId[blankNote].neighborhood, null);
});

test('같은 매장에 같은 번호(숨김 포함)나 빈 번호가 있으면 개수를 알리고 전체가 실패, 정리 뒤 다시 실행하면 성공', async () => {
  const client = await databaseAt015();
  await addCustomer(client, shopA, { phone: '01000000003' });
  const hidden = await addCustomer(client, shopA, { phone: '01000000003' });
  await client.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [hidden]);
  const empty = await addCustomer(client, shopA, { phone: '' });
  await addCustomer(client, shopB, { phone: '01000000003' }); // 다른 매장은 상관없음

  await assert.rejects(apply016(client), (error) => error.code === '23505' && /1 duplicate phone groups, 1 empty phones, 0 unnormalized phones/.test(error.message));
  const table = await client.query("SELECT to_regclass('crm.customer_notes') AS t");
  assert.equal(table.rows[0].t, null, '실패하면 아무것도 바뀌지 않는다');

  await client.query("UPDATE crm.customer SET phone = '01000000004' WHERE id = $1", [hidden]);
  await client.query('UPDATE crm.customer SET phone = NULL WHERE id = $1', [empty]);
  await apply016(client);
});

test('정규화 안 된 번호나 정규화하면 같아지는 번호가 있으면 원본을 그대로 두고 멈춘다(#103 리뷰), 숫자로 정리하면 성공', async () => {
  const client = await databaseAt015();
  const plain = await addCustomer(client, shopA, { phone: '01000001111' });
  const intl = await addCustomer(client, shopA, { phone: '+82 10 0000 1111' });
  const dashed = await addCustomer(client, shopA, { phone: '010-0000-2222' });
  await addCustomer(client, shopB, { phone: '+82 10 0000 1111' }); // 다른 매장은 중복 아님(그래도 정규화 안 됨으로 셈)

  await assert.rejects(apply016(client), (error) => error.code === '23505'
    && /1 duplicate phone groups, 0 empty phones, 3 unnormalized phones/.test(error.message));
  const kept = (await client.query('SELECT phone FROM crm.customer WHERE id = $1', [intl])).rows[0].phone;
  assert.equal(kept, '+82 10 0000 1111', '실패하면 원본을 고치지 않는다');

  await client.query("UPDATE crm.customer SET phone = '01000003333' WHERE id = $1", [intl]);
  await client.query("UPDATE crm.customer SET phone = '01000002222' WHERE id = $1", [dashed]);
  await client.query("UPDATE crm.customer SET phone = '01000001111' WHERE shop_id = $1", [shopB]);
  await apply016(client);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM crm.customer WHERE id = $1', [plain])).rows[0].n, 1);
});

test('적용 뒤: 같은 매장 같은 번호는 DB가 거부(숨김 포함), 번호 없음은 여러 명, 빈 번호 거부, CSV 출처 허용', async () => {
  const client = await databaseAt015();
  const hidden = await addCustomer(client, shopA, { phone: '01000000005' });
  await client.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [hidden]);
  await apply016(client);

  await assert.rejects(addCustomer(client, shopA, { phone: '01000000005' }), { code: '23505', constraint: 'customer_shop_phone_key' });
  await addCustomer(client, shopB, { phone: '01000000005' });
  await addCustomer(client, shopA);
  await addCustomer(client, shopA);
  await assert.rejects(addCustomer(client, shopA, { phone: '' }), { code: '23514', constraint: 'customer_phone_not_empty' });
  await client.query("INSERT INTO crm.customer (shop_id, name, created_source) VALUES ($1, 'Synthetic csv', 'csv_import')", [shopA]);
});

test('기록: 앱은 자기 매장 기록만 읽고 쓰며, 고치기·지우기는 못 한다', async () => {
  const client = await databaseAt015();
  const mine = await addCustomer(client, shopA);
  const theirs = await addCustomer(client, shopB);
  await apply016(client);
  await client.query("INSERT INTO crm.customer_notes (shop_id, customer_id, content) VALUES ($1, $2, 'Synthetic other shop note')", [shopB, theirs]);

  await asApp(client, shopA, async () => {
    const { rows } = await client.query(
      "INSERT INTO crm.customer_notes (shop_id, customer_id, content) VALUES ($1, $2, 'Synthetic note') RETURNING created_source",
      [shopA, mine],
    );
    assert.equal(rows[0].created_source, 'manual');
    assert.deepEqual((await client.query('SELECT content FROM crm.customer_notes')).rows, [{ content: 'Synthetic note' }], '다른 매장 기록은 안 보인다');
  });
  await asApp(client, shopA, () => assert.rejects(client.query('UPDATE crm.customer_notes SET content = $1', ['x']), { code: '42501' }));
  await asApp(client, shopA, () => assert.rejects(client.query('DELETE FROM crm.customer_notes'), { code: '42501' }));
  await asApp(client, shopA, () => assert.rejects(
    client.query("INSERT INTO crm.customer_notes (shop_id, customer_id, content) VALUES ($1, $2, 'x')", [shopB, theirs]),
    { code: '42501' },
  ));
  await asApp(client, shopA, () => assert.rejects(
    client.query("INSERT INTO crm.customer_notes (shop_id, customer_id, content) VALUES ($1, $2, '   ')", [shopA, mine]),
    { code: '23514' },
  ));
  await asApp(client, shopA, async () => {
    await client.query("UPDATE crm.customer SET sms_opt_out = true, neighborhood = '합성동' WHERE id = $1", [mine]);
    const { rows } = await client.query('SELECT sms_opt_out, neighborhood, version FROM crm.customer WHERE id = $1', [mine]);
    assert.deepEqual(rows[0], { sms_opt_out: true, neighborhood: '합성동', version: 2 });
  });
});
