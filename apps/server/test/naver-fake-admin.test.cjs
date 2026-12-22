const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright-core');
const { startFakeAdmin } = require('../dist/naver/fake-admin.js');
const { runRecipe } = require('../dist/naver/naver-recipe.js');

// 가상 관리 화면(ST-M9-33) 위에서 네 동작을 차례로 돌린다: 요청 확정 → 바꾸기 → 취소, 시간 막기 → 옮기기 → 풀기.
// 실행기 절차 판 fake-1과 화면 글자가 맞는지 보는 시험이다. 합성 예약 번호·시각만 쓴다.
const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
const skip = existsSync(chromePath) ? false : `Chrome 없음(${chromePath})`;
let browser;
let admin;
before(async () => {
  if (skip) return;
  browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox'] });
  admin = await startFakeAdmin();
});
after(async () => { await browser?.close(); admin?.server.close(); });
const kst = (day, hhmm) => new Date(`${day}T${hhmm}:00+09:00`);
const state = async () => (await fetch(`${admin.url}/state`)).json();

async function run(job, previousHeld) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    return await runRecipe({
      page, job: { id: 'j', shopId: 's', naverBookingRef: null, connection: { slotMinutes: 30 }, ...job },
      adminBaseUrl: admin.url, timeZone: 'Asia/Seoul', previousHeld,
    });
  } finally {
    await context.close();
  }
}

test('예약: 요청 확정 → 바꾸기 → 취소', { skip }, async () => {
  await fetch(`${admin.url}/api/request?ref=NB-SYN-9&date=2027-02-01&time=12:00`, { method: 'POST' });
  const ref = 'NB-SYN-9';
  let r = await run({ kind: 'confirm_request', slotStartAt: kst('2027-02-01', '12:00'), naverBookingRef: ref });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  r = await run({ kind: 'change_booking', previousSlotStartAt: kst('2027-02-01', '12:00'), slotStartAt: kst('2027-02-01', '15:30'), naverBookingRef: ref });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  r = await run({ kind: 'cancel_booking', slotStartAt: kst('2027-02-01', '15:30'), naverBookingRef: ref });
  assert.deepEqual(r.outcome, { status: 'succeeded', result: 'applied' });
  assert.deepEqual((await state()).bookings, [{ ref, day: '2027-02-01', time: '15:30', status: '취소' }]);
});

test('시간: 막기 → 옮기기 → 풀기', { skip }, async () => {
  let r = await run({ kind: 'block_time', slotStartAt: kst('2027-02-02', '10:00'), slotEndAt: kst('2027-02-02', '11:00') });
  assert.equal(r.outcome.status, 'succeeded');
  assert.deepEqual((await state()).blocked.filter((k) => k.startsWith('2027-02-02')), ['2027-02-02 10:00', '2027-02-02 10:30']);
  r = await run({ kind: 'move_block', slotStartAt: kst('2027-02-02', '10:30'), slotEndAt: kst('2027-02-02', '11:30'),
    previousSlotStartAt: kst('2027-02-02', '10:00'), previousSlotEndAt: kst('2027-02-02', '11:00') }, r.outcome.heldSlots);
  assert.equal(r.outcome.status, 'succeeded');
  assert.deepEqual((await state()).blocked.filter((k) => k.startsWith('2027-02-02')), ['2027-02-02 10:30', '2027-02-02 11:00']);
  r = await run({ kind: 'release_block', slotStartAt: kst('2027-02-02', '10:30'), slotEndAt: kst('2027-02-02', '11:30') }, r.outcome.heldSlots);
  assert.deepEqual([r.outcome.status, r.outcome.result], ['succeeded', 'applied']);
  assert.deepEqual((await state()).blocked.filter((k) => k.startsWith('2027-02-02')), []);
});

test('보기 화면(/view): 막은 시간·예약 상태를 보여 주고, 누를 것이 없다', async () => {
  const fake = await startFakeAdmin();
  try {
    await fetch(`${fake.url}/api/request?ref=NB-SYN-1&date=2027-02-03&time=12:00`, { method: 'POST' });
    await fetch(`${fake.url}/api/press?date=2027-02-03&time=10:00`, { method: 'POST' });
    const html = await (await fetch(`${fake.url}/view?date=2027-02-03`)).text();
    assert.match(html, /실제 네이버가 아니에요/);
    assert.match(html, /<li class="blocked"><b>10:00<\/b> 예약 불가/);
    assert.equal(html.match(/예약 불가/g).length, 1);
    assert.match(html, /NB-SYN-1<\/td><td class="wait">확정대기/);
    assert.match(html, /\?date=2027-02-02.*\?date=2027-02-04/s);
    assert.doesNotMatch(html, /<button|<form|<script/);
    // 날짜가 없거나 틀리면 오늘(매장 시간대)을 보여 준다. 들어온 글자를 화면에 되돌려 쓰지 않는다.
    const bad = await fetch(`${fake.url}/view?date=${encodeURIComponent('<script>')}`);
    assert.equal(bad.status, 200);
    assert.doesNotMatch(await bad.text(), /<script/);
    assert.equal((await fetch(`${fake.url}/view?date=2027-99-99`)).status, 200);
  } finally {
    fake.server.close();
  }
});
