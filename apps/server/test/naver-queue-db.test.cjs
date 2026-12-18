const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, test } = require('node:test');
const { Pool } = require('pg');
const { claimNaverJob, finishNaverJob, lastHeldSlots, recoverExpiredNaverLeases } = require('../dist/naver/naver-queue.js');

// 네이버 작업 대기 줄(M9 3-2-R3·3-3-R2·3-5·3-6-R3). 합성 매장·id·시간만 쓴다. 손님 정보는 없다.
const pool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
after(() => pool.end());
const consent = 'b'.repeat(64);

async function as(role, shopId, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    if (shopId) await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const db = { withSystem: (run) => as('bv_system', null, run) };

/** 매장 하나: 연결 상태와 쓰기 방식을 정해 만든다. */
async function shopWith(t, { status = 'connected', writeMode = 'test_account', consented = true } = {}) {
  const shopId = randomUUID();
  t.after(async () => {
    for (const table of ['event_log', 'naver_job', 'naver_connection']) {
      await pool.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shopId]);
    }
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 네이버 매장')", [shopId]);
  await pool.query(`
    INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
  [shopId, status, writeMode, consented ? consent : null, consented ? new Date() : null,
    status === 'connected' ? `naver/${shopId}/state.enc` : null, status === 'connected' ? new Date() : null]);
  return shopId;
}

async function addJob(shopId, { kind = 'block_time', maxAttempts = 2, deadline = null, nextAttemptAt = null } = {}) {
  const targetId = randomUUID();
  const { rows: [row] } = await pool.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key,
      slot_start_at, slot_end_at, max_attempts, requested_at, deadline_at, next_attempt_at)
    VALUES ($1, $2, 'appointment', $3, 1, $4, '2027-01-05T03:00:00Z', '2027-01-05T04:00:00Z', $5, now(), $6,
            coalesce($7, clock_timestamp()))
    RETURNING id`, [shopId, kind, targetId, `${kind}:appointment:${targetId}:1`, maxAttempts, deadline, nextAttemptAt]);
  return row.id;
}
const jobRow = async (id) => (await pool.query(
  'SELECT status, reason_code, result_code, attempts, lease_until IS NOT NULL AS leased, finished_at IS NOT NULL AS finished, held_slots FROM crm.naver_job WHERE id = $1', [id])).rows[0];
const events = async (shopId) => (await pool.query(
  "SELECT result_code, reason_code, target_kind FROM crm.event_log WHERE shop_id = $1 AND event_type = 'naver.job_result' ORDER BY recorded_at", [shopId])).rows;

/** 다른 매장(다른 테스트 파일 포함)의 작업을 건너뛰고 이 매장의 작업을 집을 때까지. */
async function claimFor(shopId) {
  for (let i = 0; i < 20; i += 1) {
    const job = await claimNaverJob(db);
    if (!job) return null;
    if (job.shopId === shopId) return job;
    await finishNaverJob(db, job, { status: 'failed', reason: 'runner_error', retryable: true });
  }
  return null;
}

test('집기: 연결·동의·쓰기 방식이 맞는 매장만, 한 매장에는 한 작업만 실행 중', async (t) => {
  const ready = await shopWith(t);
  const off = await shopWith(t, { writeMode: 'off' });
  const notConsented = await shopWith(t, { status: 'not_connected', consented: false });
  const first = await addJob(ready);
  const second = await addJob(ready);
  await addJob(off);
  await addJob(notConsented);

  const job = await claimFor(ready);
  assert.equal(job.id, first);
  assert.equal(job.connection.writeMode, 'test_account');
  assert.equal(job.connection.stateRef, `naver/${ready}/state.enc`);
  assert.deepEqual(await jobRow(first), { status: 'running', reason_code: null, result_code: null, attempts: 1, leased: true, finished: false, held_slots: [] });
  assert.equal(await claimFor(ready), null, '같은 매장의 두 번째 작업은 첫 작업이 끝날 때까지 기다린다');
  assert.equal((await jobRow(second)).status, 'queued');

  for (const shopId of [off, notConsented]) {
    const { rows } = await pool.query("SELECT status FROM crm.naver_job WHERE shop_id = $1", [shopId]);
    assert.deepEqual(rows.map((r) => r.status), ['queued'], '쓰기 꺼짐·동의 없음 매장은 집지 않는다');
  }
});

test('쓰기 방식: 기본은 시험 계정만, 실제 매장(live)은 그 방식을 다루는 실행기만 집는다', async (t) => {
  const live = await shopWith(t, { writeMode: 'live' });
  const id = await addJob(live);
  assert.equal(await claimFor(live), null);
  const job = await claimNaverJob(db, { writeModes: ['live'] });
  assert.equal(job?.id, id);
});

test('끝내기: 성공은 결과·막은 칸을 남기고, 판이 바뀐 결과(임대 잃음)는 쓰지 않는다', async (t) => {
  const shopId = await shopWith(t);
  const id = await addJob(shopId);
  const job = await claimFor(shopId);
  const held = [{ start: '2027-01-05T03:00:00Z', preExisting: false }];
  assert.equal(await finishNaverJob(db, job, { status: 'succeeded', result: 'applied', heldSlots: held }, { recipeVersion: 'fake-1', elapsedMs: 420 }), 'succeeded');
  assert.equal(await finishNaverJob(db, job, { status: 'succeeded', result: 'applied' }), 'lease_lost', '두 번 끝내지 않는다');
  const row = await jobRow(id);
  assert.deepEqual([row.status, row.result_code, row.finished, row.leased, row.held_slots], ['succeeded', 'applied', true, false, held]);
  assert.deepEqual(await events(shopId), [{ result_code: 'done', reason_code: 'applied', target_kind: 'naver_job' }]);
});

test('벽: 작업은 막힘, 연결은 다시 로그인 필요 — 그 매장의 다른 작업도 집지 않는다', async (t) => {
  const shopId = await shopWith(t);
  const first = await addJob(shopId);
  const second = await addJob(shopId);
  const job = await claimFor(shopId);
  assert.equal(await finishNaverJob(db, job, { status: 'blocked', reason: 'wall_login' }, { failedStep: 1 }), 'blocked');
  assert.deepEqual([(await jobRow(first)).status, (await jobRow(first)).reason_code], ['blocked', 'wall_login']);
  const { rows: [connection] } = await pool.query('SELECT status, blocked_reason FROM crm.naver_connection WHERE shop_id = $1', [shopId]);
  assert.deepEqual(connection, { status: 'relogin_required', blocked_reason: 'wall_login' });
  assert.equal(await claimFor(shopId), null);
  assert.equal((await jobRow(second)).status, 'queued');
  assert.deepEqual(await events(shopId), [{ result_code: 'stopped', reason_code: 'wall_login', target_kind: 'naver_job' }]);
});

test('실패: 다시 할 수 있으면 대기 줄로(횟수 남을 때), 다 쓰면 attempts_exhausted, 다시 못 하는 실패는 바로 실패', async (t) => {
  const shopId = await shopWith(t);
  const id = await addJob(shopId, { maxAttempts: 2 });
  let job = await claimFor(shopId);
  assert.equal(await finishNaverJob(db, job, { status: 'failed', reason: 'verify_failed', retryable: true }), 'requeued');
  assert.deepEqual([(await jobRow(id)).status, (await jobRow(id)).reason_code], ['queued', 'verify_failed']);
  await pool.query('UPDATE crm.naver_job SET next_attempt_at = now() WHERE id = $1', [id]);
  job = await claimFor(shopId);
  assert.equal(job.attempts, 2);
  assert.equal(await finishNaverJob(db, job, { status: 'failed', reason: 'verify_failed', retryable: true }), 'failed');
  assert.deepEqual([(await jobRow(id)).status, (await jobRow(id)).reason_code, (await jobRow(id)).finished], ['failed', 'attempts_exhausted', true]);

  const ambiguous = await addJob(shopId, { maxAttempts: 2 });
  job = await claimFor(shopId);
  assert.equal(await finishNaverJob(db, job, { status: 'failed', reason: 'ambiguous', retryable: false }), 'failed');
  assert.deepEqual([(await jobRow(ambiguous)).status, (await jobRow(ambiguous)).reason_code], ['failed', 'ambiguous'], '대상이 둘이면 다시 하지 않는다');
});

test('기한: 요청 확정 4분이 지나면 집지 않고 실패, 다시 할 시간이 없으면 대기 줄로 돌리지 않는다', async (t) => {
  const shopId = await shopWith(t);
  const late = await addJob(shopId, { kind: 'confirm_request', deadline: new Date(Date.now() - 1000) });
  assert.equal(await claimFor(shopId), null);
  assert.deepEqual([(await jobRow(late)).status, (await jobRow(late)).reason_code], ['failed', 'deadline_exceeded']);

  const tight = await addJob(shopId, { kind: 'confirm_request', deadline: new Date(Date.now() + 10_000) });
  const job = await claimFor(shopId);
  assert.equal(job.id, tight);
  assert.equal(await finishNaverJob(db, job, { status: 'failed', reason: 'verify_failed', retryable: true }), 'failed',
    '다시 시도(20초 뒤)가 기한을 넘으면 바로 실패');
  // 횟수는 남았으니 원인은 기한 부족이다(#313 Codex P2).
  assert.equal((await jobRow(tight)).reason_code, 'deadline_exceeded');
});

test('임대가 지난 작업: 횟수가 남으면 대기 줄로, 다 썼으면 실패', async (t) => {
  const shopId = await shopWith(t);
  const id = await addJob(shopId, { maxAttempts: 2 });
  let job = await claimFor(shopId);
  await pool.query("UPDATE crm.naver_job SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  assert.ok(await recoverExpiredNaverLeases(db) >= 1);
  assert.deepEqual([(await jobRow(id)).status, (await jobRow(id)).reason_code], ['queued', 'runner_error']);
  assert.equal(await finishNaverJob(db, job, { status: 'succeeded', result: 'applied' }), 'lease_lost', '늦게 온 옛 실행기 결과는 버린다');

  job = await claimFor(shopId);
  assert.equal(job.attempts, 2);
  await pool.query("UPDATE crm.naver_job SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  await recoverExpiredNaverLeases(db);
  assert.deepEqual([(await jobRow(id)).status, (await jobRow(id)).reason_code], ['failed', 'attempts_exhausted']);
});

test('동시 집기: 두 실행기가 같은 매장을 집어도 실행 중은 하나', async (t) => {
  const shopId = await shopWith(t);
  await addJob(shopId);
  await addJob(shopId);
  const [a, b] = await Promise.all([claimNaverJob(db), claimNaverJob(db)]);
  const mine = [a, b].filter((job) => job?.shopId === shopId);
  assert.equal(mine.length, 1);
  const { rows: [{ running }] } = await pool.query("SELECT count(*)::int AS running FROM crm.naver_job WHERE shop_id = $1 AND status = 'running'", [shopId]);
  assert.equal(running, 1);
});

test('막은 칸 찾기: 같은 대상의 마지막 성공 막기 작업의 칸, 마지막이 풀기면 빈 목록', async (t) => {
  const shopId = await shopWith(t);
  const target = randomUUID();
  const insert = (kind, held, finishedAt) => pool.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at, slot_end_at,
      max_attempts, requested_at, status, result_code, held_slots, finished_at)
    VALUES ($1, $2, 'calendar_block', $3, $4, $5, '2027-01-05T03:00:00Z', '2027-01-05T04:00:00Z', 1, now(), 'succeeded', 'applied', $6, $7)`,
  [shopId, kind, target, finishedAt.getTime() % 1000 + 1, `${kind}:${target}:${finishedAt.getTime()}`, JSON.stringify(held), finishedAt]);
  const job = { id: randomUUID(), shopId, targetKind: 'calendar_block', targetId: target };
  assert.deepEqual(await lastHeldSlots(db, job), []);
  const held = [{ start: '2027-01-05T03:00:00.000Z', preExisting: false }, { start: '2027-01-05T03:30:00.000Z', preExisting: true }];
  await insert('block_time', held, new Date('2026-12-17T01:00:00Z'));
  assert.deepEqual(await lastHeldSlots(db, job), held);
  assert.deepEqual(await lastHeldSlots(db, { ...job, targetId: randomUUID() }), [], '다른 대상의 칸은 보지 않는다');
  await insert('release_block', [], new Date('2026-12-17T02:00:00Z'));
  assert.deepEqual(await lastHeldSlots(db, job), []);
});
