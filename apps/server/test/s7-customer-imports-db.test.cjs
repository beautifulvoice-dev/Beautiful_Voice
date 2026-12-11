// 048 batch_job kind=customer_import(옛 020 customer_imports, S7 CSV 가져오기 기록) — 매장 격리, 같은 파일 한 번만, 고치기·지우기 없음. 합성 데이터만.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Client } = require('pg');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB] = [randomUUID(), randomUUID()];
const sha = (c) => c.repeat(64);

before(async () => {
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic IA'), ($2, 'Synthetic IB')", [shopA, shopB]);
});

after(async () => {
  try {
    await admin.query('DELETE FROM crm.batch_job WHERE shop_id IN ($1, $2)', [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
  }
});

/** bv_app 역할 + 매장 범위로 fn을 실행한다. commit이 false면 되돌린다. */
async function asApp(shopId, fn, { commit = true } = {}) {
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_app');
    await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const result = await fn(admin);
    await admin.query(commit ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

const insert = (client, shopId, fileSha, fileName = '합성 장부.csv') => client.query(
  `INSERT INTO crm.batch_job (shop_id, kind, dedupe_key, file_name, totals, result, status)
   VALUES ($1, 'customer_import', $2, $3, '{"rows": 1}', '{"rows": []}', 'done') RETURNING id`, [shopId, fileSha, fileName]);

test('앱은 자기 매장에 가져오기 기록을 남기고, 같은 매장 같은 파일은 두 번 못 남긴다', async () => {
  await asApp(shopA, (c) => insert(c, shopA, sha('a')));
  await assert.rejects(asApp(shopA, (c) => insert(c, shopA, sha('a'))), (e) => e.code === '23505');
  // 다른 매장은 같은 파일이어도 따로 가져올 수 있다
  await asApp(shopB, (c) => insert(c, shopB, sha('a')));
});

test('다른 매장 기록은 보이지 않고 대신 남길 수도 없다', async () => {
  const seen = await asApp(shopB, (c) => c.query('SELECT shop_id FROM crm.batch_job'));
  assert.ok(seen.rows.every((r) => r.shop_id === shopB));
  await assert.rejects(asApp(shopB, (c) => insert(c, shopA, sha('b'))), (e) => e.code === '42501');
});

test('기록은 고치거나 지울 수 없다(INSERT·SELECT만)', async () => {
  // 048: 일괄 승인 진행 기록 때문에 앱에 result 고치기 칸 권한이 있지만, 제한 정책이 가져오기 기록은 고치지 못하게 막는다(0줄).
  const { rowCount } = await asApp(shopA, (c) => c.query("UPDATE crm.batch_job SET result = '{}' WHERE kind = 'customer_import'"));
  assert.equal(rowCount, 0);
  await assert.rejects(asApp(shopA, (c) => c.query("UPDATE crm.batch_job SET file_name = '바꿈.csv'")), (e) => e.code === '42501');
  await assert.rejects(asApp(shopA, (c) => c.query('DELETE FROM crm.batch_job')), (e) => e.code === '42501');
});

test('지문은 소문자 16진수 64자, 파일 이름은 비거나 200자를 넘을 수 없다', async () => {
  for (const [fileSha, name] of [[sha('A'), 'a.csv'], ['abc', 'a.csv'], [sha('c'), '   '], [sha('d'), 'x'.repeat(201)]]) {
    await assert.rejects(asApp(shopA, (c) => insert(c, shopA, fileSha, name), { commit: false }), (e) => e.code === '23514', `${fileSha.slice(0, 3)} ${name.slice(0, 5)}`);
  }
});

test('운영 역할은 매장 범위를 둬도 가져오기 기록만 읽고 일괄 승인 기록은 못 읽는다 (#261)', async () => {
  await insert(admin, shopA, sha('c'));
  await admin.query(`INSERT INTO crm.batch_job (shop_id, kind, dedupe_key, request_fingerprint, date_scope, snapshot_at, status, result)
    VALUES ($1, 'completion', $2, $3, 'today', now(), 'done', '{"synthetic":true}')`, [shopA, randomUUID(), sha('d')]);
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_ops');
    await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopA]);
    const { rows } = await admin.query('SELECT DISTINCT kind FROM crm.batch_job WHERE shop_id = $1', [shopA]);
    assert.deepEqual(rows, [{ kind: 'customer_import' }]);
  } finally {
    await admin.query('ROLLBACK');
  }
});
