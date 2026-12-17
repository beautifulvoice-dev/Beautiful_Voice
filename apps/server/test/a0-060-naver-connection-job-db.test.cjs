require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

// v2.6.2 A0-5(060): 네이버 연결·작업. 손님 정보 없이 합성 매장·id만 쓴다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const consent = 'a'.repeat(64);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'A0 naver link'),($2,'A0 naver link other')", shops);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['naver_job', 'naver_connection']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const asRole = async (role, shopId, fn) => {
  await admin.query('BEGIN');
  try {
    await admin.query(`SET LOCAL ROLE ${role}`);
    if (shopId) await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const result = await fn(admin);
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
};
const job = (values = {}, shopId = shop) => db.withShop(shopId, (client) => {
  const target = values.target ?? randomUUID();
  const row = { kind: 'confirm_request', target_kind: 'appointment', slot: '2027-01-05T03:00:00Z', ...values };
  return client.query(
    `INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
       max_attempts, requested_at, deadline_at)
     VALUES ($1, $2, $3, $4, 1, $5, $6, 2, now(), now() + interval '30 minutes') RETURNING *`,
    [shopId, row.kind, row.target_kind, target, values.key ?? `${row.kind}:${row.target_kind}:${target}:1`, row.slot])
    .then((r) => r.rows[0]);
});

test('연결: 원장은 동의·로그인 시작만, 연결됨은 배경 작업만 — 동의 없이는 로그인 단계로 못 간다', async () => {
  await db.withShop(shop, (client) => client.query('INSERT INTO crm.naver_connection (shop_id) VALUES ($1)', [shop]));
  await assert.rejects(db.withShop(shop, (client) => client.query(
    "UPDATE crm.naver_connection SET status = 'login_pending', login_expires_at = now() + interval '10 minutes'")),
  { code: '23514', constraint: 'naver_connection_consent_first' });
  await db.withShop(shop, (client) => client.query(
    `UPDATE crm.naver_connection SET status = 'login_pending', consent_version = $1, consented_at = now(),
       login_method = 'qr', login_started_at = now(), login_expires_at = now() + interval '10 minutes'`, [consent]));
  await assert.rejects(db.withShop(shop, (client) => client.query(
    "UPDATE crm.naver_connection SET status = 'connected', state_ref = 'shops/x/state.enc', connected_at = now()")),
  /row-level security/);
  await asRole('bv_system', shop, (c) => c.query(
    "UPDATE crm.naver_connection SET status = 'connected', state_ref = 'shops/x/state.enc', state_saved_at = now(), connected_at = now()"));
  const { rows: [row] } = await db.withShop(shop, (client) => client.query('SELECT status, write_mode, version FROM crm.naver_connection'));
  assert.deepEqual(row, { status: 'connected', write_mode: 'off', version: 3 });
  await assert.rejects(db.withShop(shop, (client) => client.query('SELECT state_ref FROM crm.naver_connection')), { code: '42501' });
});

test('연결: 동의 기록은 지우지 못하고, 쓰기 방식은 운영 명령만 바꾼다', async () => {
  await assert.rejects(asRole('bv_system', shop, (c) => c.query('UPDATE crm.naver_connection SET consented_at = NULL')),
    { code: '42501' }, '배경 작업에는 동의 칸 권한이 없다');
  await assert.rejects(admin.query('UPDATE crm.naver_connection SET consented_at = NULL, consent_version = NULL WHERE shop_id = $1', [shop]),
    { code: '23514' });
  await assert.rejects(db.withShop(shop, (client) => client.query("UPDATE crm.naver_connection SET write_mode = 'live'")), { code: '42501' });
  await asRole('bv_provision', shop, (c) => c.query("UPDATE crm.naver_connection SET write_mode = 'test_account'"));
  const seen = await db.withShop(otherShop, (client) => client.query('SELECT shop_id FROM crm.naver_connection'));
  assert.equal(seen.rowCount, 0, '다른 매장 연결은 보이지 않는다');
});

test('작업: 원장 요청은 요청 확정·시간 막기 종류만 넣고(069), 같은 열쇠·같은 대상의 대기 작업은 하나', async () => {
  const target = randomUUID();
  await job({ target });
  await assert.rejects(job({ target }), { code: '23505' });
  await assert.rejects(job({ target, key: `confirm_request:appointment:${target}:2` }), { code: '23505' });
  await assert.rejects(job({ kind: 'cancel_booking' }), /row-level security/, '네이버 예약 변경·취소는 아직 열지 않았다');
  await assert.rejects(asRole('bv_system', shop, (c) => c.query(
    `INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
       max_attempts, requested_at) VALUES ($1, 'cancel_booking', 'calendar_block', gen_random_uuid(), 1, 'k', now(), 4, now())`, [shop])),
  { code: '23514', constraint: 'naver_job_target_by_kind' });
});

test('작업: 상태는 정해진 길로만 — 실행은 배경 작업, 성공 뒤에는 원장이 못 고친다', async () => {
  const created = await job();
  await assert.rejects(asRole('bv_system', shop, (c) => c.query(
    "UPDATE crm.naver_job SET status = 'succeeded', result_code = 'applied', finished_at = now() WHERE id = $1", [created.id])),
  { code: '23514', constraint: 'naver_job_transition' });
  await asRole('bv_system', shop, async (c) => {
    await c.query("UPDATE crm.naver_job SET status = 'running', lease_until = now() + interval '2 minutes', started_at = now() WHERE id = $1",
      [created.id]);
    await c.query(`UPDATE crm.naver_job SET status = 'succeeded', lease_until = NULL, result_code = 'applied', finished_at = now(),
      held_slots = '[{"start":"2027-01-05T03:00:00Z","preExisting":false}]' WHERE id = $1`, [created.id]);
  });
  const touched = await db.withShop(shop, (client) => client.query(
    "UPDATE crm.naver_job SET status = 'queued' WHERE id = $1", [created.id]));
  assert.equal(touched.rowCount, 0);
  await assert.rejects(admin.query('UPDATE crm.naver_job SET target_id = gen_random_uuid() WHERE id = $1', [created.id]),
    { code: '23514', constraint: 'naver_job_identity_final' });
});

test('작업: 막힌 작업은 원장이 다시 줄 세우거나 직접 처리했다고 닫는다', async () => {
  const created = await job();
  await asRole('bv_system', shop, async (c) => {
    await c.query("UPDATE crm.naver_job SET status = 'running', lease_until = now() + interval '2 minutes' WHERE id = $1", [created.id]);
    await c.query("UPDATE crm.naver_job SET status = 'blocked', lease_until = NULL, reason_code = 'wall_login' WHERE id = $1", [created.id]);
  });
  await assert.rejects(db.withShop(shop, (client) => client.query(
    "UPDATE crm.naver_job SET status = 'resolved_manually', finished_at = now() WHERE id = $1", [created.id])),
  { code: '23514', constraint: 'naver_job_result_by_status' });
  await db.withShop(shop, (client) => client.query(
    "UPDATE crm.naver_job SET status = 'resolved_manually', result_code = 'manual', finished_at = now() WHERE id = $1", [created.id]));
  const other = await db.withShop(otherShop, (client) => client.query('SELECT id FROM crm.naver_job WHERE id = $1', [created.id]));
  assert.equal(other.rowCount, 0);
});
