const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Pool } = require('pg');
const { chromium } = require('playwright-core');
const { runNaverOnce } = require('../dist/naver/naver-runner.js');

// 실행기 한 바퀴: 대기 줄 → 가상 관리 화면 → 결과(M9 AC-3-3-1, AC-3-5-1, AC-3-6-3). 합성 매장·번호만, 실제 네이버 접속 없음.
const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
const skip = existsSync(chromePath) ? false : `Chrome 없음(${chromePath})`;
const BASE = 'https://fake-admin.test';
const pool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
let browser;
before(async () => { if (!skip) browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND'] }); });
after(async () => { await browser?.close(); await pool.end(); });

async function as(role, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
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
const db = { withSystem: (run) => as('bv_system', run) };

/** 가상 화면: 확정대기 한 줄, 또는 로그인 벽. 누르면 확정으로 바뀐다. */
const screen = (ref, wall) => `<!doctype html><meta charset="utf-8"><body>${wall
  ? '<form><input type="password"><button>로그인</button></form>'
  : `<table><tr data-row="booking"><td data-col="ref">${ref}</td><td>2027-01-05 12:00</td><td class="st">확정대기</td><td><button>확정하기</button></td></tr></table>`}
  <div role="dialog" id="ask" hidden><p>예약을 확정할까요?</p><button id="ok">확인</button></div>
  <script>
    document.querySelectorAll('[data-row] button').forEach((b) => b.onclick = () => { document.getElementById('ask').hidden = false; });
    const ok = document.getElementById('ok');
    ok.onclick = () => { document.getElementById('ask').hidden = true; document.querySelector('.st').textContent = '확정'; };
  </script></body>`;

const port = (wall = false, opened = []) => ({
  async openPage(job) {
    opened.push(job.shopId);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route(`${BASE}/**`, (route) => route.fulfill({ contentType: 'text/html', body: screen(job.naverBookingRef, wall) }));
    return { page, close: () => context.close() };
  },
});

async function shopWithJob(t, { consented = true } = {}) {
  const shopId = randomUUID();
  const ref = `NB-${shopId.slice(0, 8)}`;
  t.after(async () => {
    for (const table of ['event_log', 'naver_job', 'naver_connection']) await pool.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shopId]);
    await pool.query('DELETE FROM crm.shop WHERE id = $1', [shopId]);
  });
  await pool.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 실행기 매장')", [shopId]);
  await pool.query(`
    INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at)
    VALUES ($1, $2, 'test_account', $3, $4, $5, now(), now())`,
  [shopId, consented ? 'connected' : 'not_connected', consented ? 'c'.repeat(64) : null, consented ? new Date() : null,
    consented ? `naver/${shopId}/state.enc` : null]);
  const target = randomUUID();
  const { rows: [job] } = await pool.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
      naver_booking_ref, max_attempts, requested_at, deadline_at)
    VALUES ($1, 'confirm_request', 'appointment', $2, 1, $3, '2027-01-05T03:00:00Z', $4, 2, now(), now() + interval '4 minutes')
    RETURNING id`, [shopId, target, `confirm_request:appointment:${target}:1`, ref]);
  return { shopId, jobId: job.id };
}

/** 다른 매장 작업이 있어도 이 매장 작업이 끝날 때까지 돈다. */
async function runUntil(jobId, browserPort) {
  for (let i = 0; i < 10; i += 1) {
    const { rows: [row] } = await pool.query('SELECT status FROM crm.naver_job WHERE id = $1', [jobId]);
    if (row.status !== 'queued') return row.status;
    if (await runNaverOnce(db, browserPort, { adminBaseUrl: BASE }) === 'idle') return row.status;
  }
  return null;
}

test('수락된 요청 확정: 가상 화면에서 확정하고 결과를 남긴다', { skip }, async (t) => {
  const { shopId, jobId } = await shopWithJob(t);
  assert.equal(await runUntil(jobId, port()), 'succeeded');
  const { rows: [row] } = await pool.query('SELECT result_code, recipe_version, attempts FROM crm.naver_job WHERE id = $1', [jobId]);
  assert.deepEqual(row, { result_code: 'applied', recipe_version: 'fake-1', attempts: 1 });
  const { rows: events } = await pool.query("SELECT result_code FROM crm.event_log WHERE shop_id = $1 AND event_type = 'naver.job_result'", [shopId]);
  assert.deepEqual(events.map((e) => e.result_code), ['done']);
});

test('로그인 벽: 누르지 않고 멈추고 연결은 다시 로그인 필요', { skip }, async (t) => {
  const { shopId, jobId } = await shopWithJob(t);
  assert.equal(await runUntil(jobId, port(true)), 'blocked');
  const { rows: [c] } = await pool.query('SELECT status, blocked_reason FROM crm.naver_connection WHERE shop_id = $1', [shopId]);
  assert.deepEqual(c, { status: 'relogin_required', blocked_reason: 'wall_login' });
});

test('동의 없는 매장: 브라우저를 열지도 않는다', { skip }, async (t) => {
  const { shopId, jobId } = await shopWithJob(t, { consented: false });
  const opened = [];
  await runUntil(jobId, port(false, opened));
  assert.ok(!opened.includes(shopId));
  const { rows: [row] } = await pool.query('SELECT status FROM crm.naver_job WHERE id = $1', [jobId]);
  assert.equal(row.status, 'queued');
});
