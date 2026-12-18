const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');
const { runRecipe } = require('../dist/naver/naver-recipe.js');

// 네이버에서 온 예약 바꾸기·취소 절차(M9-R7·R9)를 합성 가상 관리 화면에서 돌린다. 실제 네이버 접속 없음.
const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
const skip = existsSync(chromePath) ? false : `Chrome 없음(${chromePath})`;
const BASE = 'https://fake-admin.test';
let browser;
before(async () => { if (!skip) browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND'] }); });
after(async () => { await browser?.close(); });
const kst = (day, hhmm) => new Date(`${day}T${hhmm}:00+09:00`);

/** rows: [{ ref, day, time, status }]. 화면이 줄을 그 자리에서 바꾼다. noApply면 눌러도 안 바뀐다. */
async function run(job, { rows, noApply = false, popup = false }) {
  const html = `<!doctype html><meta charset="utf-8"><body><table>${rows.map((r, i) => `<tr data-row="booking" data-i="${i}">
    <td data-col="ref">${r.ref}</td><td class="when">${r.day} ${r.time}</td><td data-col="status">${r.status}</td>
    <td>${r.status === '확정' ? '<button class="chg">예약 변경</button><button class="cnl">예약 취소</button>' : ''}</td></tr>`).join('')}</table>
    ${popup ? '<div role="dialog">공지</div>' : ''}
    <div role="dialog" id="cancel" hidden><p>예약을 취소할까요?</p><button id="cok">확인</button></div>
    <div role="dialog" id="change" hidden><p>예약 시간 변경</p><input name="date"><input name="time"><button id="chok">변경하기</button></div>
    <script>
      let row;
      document.querySelectorAll('.cnl').forEach((b) => b.onclick = () => { row = b.closest('tr'); document.getElementById('cancel').hidden = false; });
      document.querySelectorAll('.chg').forEach((b) => b.onclick = () => { row = b.closest('tr'); document.getElementById('change').hidden = false; });
      document.getElementById('cok').onclick = () => { document.getElementById('cancel').hidden = true;
        ${noApply ? '' : "row.querySelector('[data-col=status]').textContent = '취소'; row.querySelectorAll('button').forEach((x) => x.remove());"} };
      document.getElementById('chok').onclick = () => { const d = document.getElementById('change'); d.hidden = true;
        ${noApply ? '' : "row.querySelector('.when').textContent = d.querySelector('[name=date]').value + ' ' + d.querySelector('[name=time]').value;"} };
    </script></body>`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const urls = [];
  await page.route(`${BASE}/**`, (route) => { urls.push(route.request().url()); route.fulfill({ contentType: 'text/html', body: html }); });
  try {
    const result = await runRecipe({ page, job: { id: 'j', shopId: 's', connection: { slotMinutes: 30 }, naverBookingRef: null, ...job }, adminBaseUrl: BASE, timeZone: 'Asia/Seoul' });
    const after = await page.locator('[data-row]').evaluateAll((els) => els.map((e) => `${e.querySelector('.when').textContent}|${e.querySelector('[data-col=status]').textContent}`));
    return { ...result, after, urls };
  } finally {
    await context.close();
  }
}

const confirmed = (ref, time, day = '2027-01-10') => ({ ref, day, time, status: '확정' });

test('취소: 번호로 찾은 확정 예약을 취소하고 화면에서 확인한다', { skip }, async () => {
  const r = await run({ kind: 'cancel_booking', slotStartAt: kst('2027-01-10', '12:00'), naverBookingRef: 'NB-2' },
    { rows: [confirmed('NB-1', '12:00'), confirmed('NB-2', '12:00')] });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  assert.deepEqual(r.after, ['2027-01-10 12:00|확정', '2027-01-10 12:00|취소']);
});

test('취소: 번호는 칸 전체가 같을 때만 — NB-2는 NB-20 줄을 취소하지 않는다(#314 Codex P2)', { skip }, async () => {
  const r = await run({ kind: 'cancel_booking', slotStartAt: kst('2027-01-10', '12:00'), naverBookingRef: 'NB-2' },
    { rows: [confirmed('NB-20', '12:00')] });
  assert.deepEqual(r.outcome, { status: 'failed', reason: 'target_not_found', retryable: true });
  assert.deepEqual(r.after, ['2027-01-10 12:00|확정']);
});

test('취소: 이미 취소면 누르지 않는다, 번호 없이 같은 시각 확정이 둘이면 멈춘다', { skip }, async () => {
  const done = await run({ kind: 'cancel_booking', slotStartAt: kst('2027-01-10', '12:00'), naverBookingRef: 'NB-1' },
    { rows: [{ ...confirmed('NB-1', '12:00'), status: '취소' }] });
  assert.deepEqual(done.outcome, { status: 'succeeded', result: 'already_applied' });
  const two = await run({ kind: 'cancel_booking', slotStartAt: kst('2027-01-10', '12:00') },
    { rows: [confirmed('NB-1', '12:00'), confirmed('NB-2', '12:00')] });
  assert.deepEqual(two.outcome, { status: 'failed', reason: 'ambiguous', retryable: false });
  assert.deepEqual(two.after, ['2027-01-10 12:00|확정', '2027-01-10 12:00|확정']);
});

test('바꾸기: 옛 시각의 확정 예약을 새 시각으로 바꾸고 확인한다(번호 없이)', { skip }, async () => {
  const r = await run({ kind: 'change_booking', previousSlotStartAt: kst('2027-01-10', '12:00'), slotStartAt: kst('2027-01-10', '14:00') },
    { rows: [confirmed('NB-1', '12:00'), confirmed('NB-2', '13:00')] });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  assert.deepEqual(r.after, ['2027-01-10 14:00|확정', '2027-01-10 13:00|확정']);
  assert.deepEqual(r.urls, [`${BASE}/bookings?date=2027-01-10`]);
});

test('바꾸기: 번호로 찾은 줄이 이미 새 시각이면 누르지 않는다', { skip }, async () => {
  const r = await run({ kind: 'change_booking', previousSlotStartAt: kst('2027-01-10', '12:00'), slotStartAt: kst('2027-01-10', '14:00'), naverBookingRef: 'NB-1' },
    { rows: [confirmed('NB-1', '14:00')] });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'already_applied' });
});

test('바꾸기: 눌렀는데 화면이 안 바뀌면 verify_failed, 모르는 창이면 누르기 전에 멈춘다', { skip }, async () => {
  const job = { kind: 'change_booking', previousSlotStartAt: kst('2027-01-10', '12:00'), slotStartAt: kst('2027-01-10', '14:00'), naverBookingRef: 'NB-1' };
  const stuck = await run(job, { rows: [confirmed('NB-1', '12:00')], noApply: true });
  assert.deepEqual(stuck.outcome, { status: 'failed', reason: 'verify_failed', retryable: true });
  const popup = await run(job, { rows: [confirmed('NB-1', '12:00')], popup: true });
  assert.deepEqual(popup.outcome, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  assert.deepEqual(popup.after, ['2027-01-10 12:00|확정']);
});
