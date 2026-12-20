const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');
const { runRecipe } = require('../dist/naver/naver-recipe.js');

// 요청 확정 절차를 합성 가상 관리 화면에서 돌린다(M9 3-3, 3-5). 실제 네이버에는 접속하지 않는다.
// 화면은 page.route로 가짜 주소(fake-admin.test)에 붙인다. 예약 번호·시간만 있고 손님 정보는 없다.
const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
const skip = existsSync(chromePath) ? false : `Chrome 없음(${chromePath})`;
const BASE = 'https://fake-admin.test';
let browser;
before(async () => { if (!skip) browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND'] }); });
after(async () => { await browser?.close(); });

/** 가상 예약 목록. rows: [{ ref, time, status }], 그리고 화면이 할 일(벽·늦은 반영 등). */
function adminHtml({ rows, wall = null, popup = false, nativeConfirm = false, noApply = false, extraDialog = false }) {
  const list = rows.map((r) => `<tr data-row="booking"><td data-col="ref">${r.ref}</td><td>2027-01-05 ${r.time}</td>
    <td class="st">${r.status}</td><td>${r.status === '확정대기' ? '<button>확정하기</button>' : ''}</td></tr>`).join('');
  const walls = {
    login: '<form><input name="id"><input type="password" name="pw"><button>로그인</button></form>',
    captcha: '<p>자동입력 방지 문자를 입력해 주세요</p>',
    twoFactor: '<p>새로운 기기에서 로그인했어요. 2단계 인증을 승인해 주세요</p>',
  };
  return `<!doctype html><meta charset="utf-8"><body>
  ${wall ? walls[wall] : `<table>${list}</table>`}
  ${popup ? '<div role="dialog"><p>새 기능 안내</p><button>닫기</button></div>' : ''}
  <div role="dialog" id="ask" hidden><p>예약을 확정할까요?</p><button id="ok">확인</button></div>
  <script>
    let target;
    document.querySelectorAll('[data-row] button').forEach((b) => b.onclick = () => {
      ${nativeConfirm ? 'confirm("정말요?");' : ''}
      target = b.closest('tr'); document.getElementById('ask').hidden = false;
      ${extraDialog ? "const d=document.createElement('div');d.setAttribute('role','dialog');d.textContent='이벤트 안내';document.body.append(d);" : ''}
    });
    document.getElementById('ok').onclick = () => {
      document.getElementById('ask').hidden = true;
      ${noApply ? '' : "setTimeout(() => { target.querySelector('.st').textContent = '확정'; target.querySelector('button').remove(); }, 300);"}
    };
  </script></body>`;
}

async function run(screen, jobPatch = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const urls = [];
  await page.route(`${BASE}/**`, (route) => { urls.push(route.request().url()); route.fulfill({ contentType: 'text/html', body: adminHtml(screen) }); });
  const job = {
    id: 'job-1', shopId: 'shop-1', kind: 'confirm_request', slotStartAt: new Date('2027-01-05T03:00:00Z'),
    naverBookingRef: 'NB-1001', ...jobPatch,
  };
  try {
    const result = await runRecipe({ page, job, adminBaseUrl: BASE, timeZone: 'Asia/Seoul' });
    const statuses = await page.locator('[data-row] .st').allInnerTexts().catch(() => []);
    return { ...result, statuses, urls };
  } finally {
    await context.close();
  }
}

const pending = (ref, time = '12:00') => ({ ref, time, status: '확정대기' });

test('번호로 찾은 확정대기 예약 하나를 확정하고 화면에서 확인한다', { skip }, async () => {
  const r = await run({ rows: [pending('NB-1001'), pending('NB-1002', '13:00')] });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  assert.deepEqual(r.statuses, ['확정', '확정대기'], '다른 예약은 건드리지 않는다');
  assert.equal(r.info.recipeVersion, 'fake-1');
  assert.deepEqual(r.urls, [`${BASE}/bookings?date=2027-01-05`], '서울 날짜로 목록을 연다');
});

test('이미 확정된 예약은 누르지 않고 성공(already_applied)', { skip }, async () => {
  const r = await run({ rows: [{ ref: 'NB-1001', time: '12:00', status: '확정' }] });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'already_applied' });
});

test('번호가 없으면 날짜·시각으로 찾고, 둘이면 아무것도 누르지 않는다', { skip }, async () => {
  const one = await run({ rows: [pending('NB-1', '12:00'), pending('NB-2', '13:00')] }, { naverBookingRef: null });
  assert.deepEqual(one.outcome, { status: 'succeeded', result: 'applied' });
  assert.deepEqual(one.statuses, ['확정', '확정대기']);
  const two = await run({ rows: [pending('NB-1', '12:00'), pending('NB-2', '12:00')] }, { naverBookingRef: null });
  assert.deepEqual(two.outcome, { status: 'failed', reason: 'ambiguous', retryable: false });
  assert.deepEqual(two.statuses, ['확정대기', '확정대기']);
  assert.equal(two.info.failedStep, 2);
});

test('대상이 없으면 target_not_found(다시 할 수 있음)', { skip }, async () => {
  const r = await run({ rows: [pending('NB-9999')] });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'target_not_found', retryable: true });
});

test('예약 번호는 칸 전체가 같을 때만 — NB-1001은 NB-10010을 누르지 않는다(#314 Codex P2)', { skip }, async () => {
  const r = await run({ rows: [pending('NB-10010'), pending('xNB-1001', '13:00')] });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'target_not_found', retryable: true });
  assert.deepEqual(r.statuses, ['확정대기', '확정대기']);
});

for (const [wall, reason] of [['login', 'wall_login'], ['captcha', 'wall_captcha'], ['twoFactor', 'wall_two_factor']]) {
  test(`벽(${wall})이면 아무것도 누르지 않고 멈춘다`, { skip }, async () => {
    const r = await run({ rows: [pending('NB-1001')], wall });
    assert.deepEqual(r.outcome, { status: 'blocked', reason });
    assert.equal(r.info.failedStep, 1);
  });
}

test('모르는 창이 떠 있으면 누르기 전에 멈춘다', { skip }, async () => {
  const r = await run({ rows: [pending('NB-1001')], popup: true });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  assert.deepEqual(r.statuses, ['확정대기']);
});

test('확정 창과 함께 모르는 창이 뜨면 확인을 누르지 않는다', { skip }, async () => {
  const r = await run({ rows: [pending('NB-1001')], extraDialog: true });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  assert.equal(r.info.failedStep, 5);
  assert.deepEqual(r.statuses, ['확정대기']);
});

test('브라우저 확인 창(confirm)은 닫고 모르는 창으로 멈춘다', { skip }, async () => {
  const r = await run({ rows: [pending('NB-1001')], nativeConfirm: true });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  assert.deepEqual(r.statuses, ['확정대기']);
});

test('눌렀는데 화면이 안 바뀌면 verify_failed(다시 할 수 있음)', { skip }, async () => {
  const r = await run({ rows: [pending('NB-1001')], noApply: true });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'verify_failed', retryable: true });
  assert.equal(r.info.failedStep, 6);
});
