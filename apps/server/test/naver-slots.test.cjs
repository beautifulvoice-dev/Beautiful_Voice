const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');
const { runRecipe, slotStarts } = require('../dist/naver/naver-recipe.js');

// 시간 막기·옮기기·풀기 절차(M9 3-2, M9-R7·R11)를 합성 가상 화면(간단 예약 관리)에서 돌린다. 실제 네이버 접속 없음.
// 화면 상태는 테스트가 가진 Map(시각 → 막힘 여부)이고, 버튼을 누르면 그 Map이 바뀐다.
const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
const skip = existsSync(chromePath) ? false : `Chrome 없음(${chromePath})`;
const BASE = 'https://fake-admin.test';
let browser;
before(async () => { if (!skip) browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND'] }); });
after(async () => { await browser?.close(); });

const TIMES = ['11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00'];
const kst = (hhmm) => new Date(`2027-01-05T${hhmm}:00+09:00`);

/** blocked: 처음부터 막힌 시각들. failOn: 이 시각의 막기를 누르면 화면이 안 바뀐다. popupAfter: 이만큼 누른 뒤 모르는 창. */
async function run(job, { blocked = [], failOn = null, popupAfter = null, previousHeld } = {}) {
  const state = new Map(TIMES.map((t) => [t, blocked.includes(t)]));
  let presses = 0;
  const html = () => `<!doctype html><meta charset="utf-8"><body><table>${TIMES.map((t) => `<tr data-row="slot"><td>${t}</td>
    <td>${state.get(t) ? '예약 불가' : '예약 가능'}</td><td><button data-t="${t}">${state.get(t) ? '풀기' : '막기'}</button></td></tr>`).join('')}</table>
    ${popupAfter !== null && presses >= popupAfter ? '<div role="dialog">이벤트 안내</div>' : ''}
    <script>document.querySelectorAll('button').forEach((b) => b.onclick = () => fetch('/press?t=' + b.dataset.t).then(() => location.reload()));</script></body>`;
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route(`${BASE}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/press') {
      const t = url.searchParams.get('t');
      presses += 1;
      if (!(t === failOn && !state.get(t))) state.set(t, !state.get(t));
      return route.fulfill({ body: 'ok' });
    }
    return route.fulfill({ contentType: 'text/html', body: html() });
  });
  const full = {
    id: 'job', shopId: 'shop', kind: 'block_time', connection: { slotMinutes: 30, writeMode: 'test_account', stateRef: 'x' }, ...job,
  };
  try {
    const result = await runRecipe({ page, job: full, adminBaseUrl: BASE, timeZone: 'Asia/Seoul', previousHeld });
    return { ...result, blocked: TIMES.filter((t) => state.get(t)) };
  } finally {
    await context.close();
  }
}

test('칸 나누기: [12:00, 13:30)은 30분 칸 셋', () => {
  assert.deepEqual(slotStarts(kst('12:00'), kst('13:30'), 30).map((d) => d.toISOString()),
    ['2027-01-05T03:00:00.000Z', '2027-01-05T03:30:00.000Z', '2027-01-05T04:00:00.000Z']);
});

test('막기: 열린 칸만 누르고, 원래 막혀 있던 칸은 preExisting으로 적는다', { skip }, async () => {
  const r = await run({ slotStartAt: kst('12:00'), slotEndAt: kst('13:30') }, { blocked: ['12:30'] });
  assert.equal(r.outcome.status, 'succeeded');
  assert.equal(r.outcome.result, 'applied');
  assert.deepEqual(r.blocked, ['12:00', '12:30', '13:00']);
  assert.deepEqual(r.outcome.heldSlots.map((h) => h.preExisting), [false, true, false]);
});

test('막기를 다시 돌려도 더 누르지 않는다(already_applied), 전에 막은 칸 표시는 이어진다', { skip }, async () => {
  const previousHeld = [{ start: kst('12:00').toISOString(), preExisting: false }];
  const r = await run({ slotStartAt: kst('12:00'), slotEndAt: kst('12:30') }, { blocked: ['12:00'], previousHeld });
  assert.deepEqual([r.outcome.status, r.outcome.result], ['succeeded', 'already_applied']);
  assert.deepEqual(r.outcome.heldSlots, previousHeld);
});

test('옮기기: 새 칸을 막고, 옛 칸 중 우리가 막은 것만 푼다(겹치는 칸은 그대로)', { skip }, async () => {
  const previousHeld = [
    { start: kst('11:00').toISOString(), preExisting: false },
    { start: kst('11:30').toISOString(), preExisting: true },
    { start: kst('12:00').toISOString(), preExisting: false },
  ];
  const r = await run({ kind: 'move_block', slotStartAt: kst('12:00'), slotEndAt: kst('13:00'), previousSlotStartAt: kst('11:00'), previousSlotEndAt: kst('12:30') },
    { blocked: ['11:00', '11:30', '12:00'], previousHeld });
  assert.equal(r.outcome.status, 'succeeded');
  assert.deepEqual(r.blocked, ['11:30', '12:00', '12:30'], '원래 막혀 있던 11:30은 풀지 않는다');
  assert.deepEqual(r.outcome.heldSlots, [
    { start: kst('12:00').toISOString(), preExisting: false },
    { start: kst('12:30').toISOString(), preExisting: false },
  ]);
});

test('풀기: 우리가 막은 칸만 풀고, 이미 풀려 있으면 누르지 않는다', { skip }, async () => {
  const previousHeld = [
    { start: kst('12:00').toISOString(), preExisting: false },
    { start: kst('12:30').toISOString(), preExisting: true },
    { start: kst('13:00').toISOString(), preExisting: false },
  ];
  const r = await run({ kind: 'release_block', slotStartAt: kst('12:00'), slotEndAt: kst('13:30') }, { blocked: ['12:00', '12:30'], previousHeld });
  assert.deepEqual([r.outcome.status, r.outcome.result], ['succeeded', 'applied']);
  assert.deepEqual(r.outcome.heldSlots, []);
  assert.deepEqual(r.blocked, ['12:30']);
});

test('중간에 화면이 안 바뀌면 이번에 막은 칸을 되돌리고 verify_failed', { skip }, async () => {
  const r = await run({ slotStartAt: kst('12:00'), slotEndAt: kst('13:30') }, { failOn: '13:00' });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'verify_failed', retryable: true });
  assert.equal(r.info.failedStep, 3);
  assert.deepEqual(r.blocked, [], '12:00·12:30을 다시 풀어 둔다');
});

test('모르는 창이 뜨면 더 누르지 않고 멈춘다', { skip }, async () => {
  const r = await run({ slotStartAt: kst('12:00'), slotEndAt: kst('13:30') }, { popupAfter: 1 });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  assert.deepEqual(r.blocked, ['12:00'], '창이 떠 있으면 되돌리기도 누르지 않는다');
});
