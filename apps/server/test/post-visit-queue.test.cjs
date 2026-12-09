const assert = require('node:assert/strict');
const { test } = require('node:test');
const { queueApprovedPostVisit } = require('../dist/sms/post-visit-queue.js');

const snapshot = {
  customer_id: 'fixture-customer', cycle_seq: 1, customer_name: '합성',
  phone: '01000001234', start_at: new Date('2026-11-26T00:30:00Z'),
  timezone: 'America/Los_Angeles', shop_name: '합성 매장', active: true, sms_opt_out: false,
  wallet_balance: '75000', primary_pass_name: '대표 관리권', primary_pass_remaining: '6', owner_contact_phone: '01000000000',
};
const FOOTER = '\n문의 010-0000-0000';
const holdings = '{횟수권 이름} / {남은 횟수} / {지갑 잔액}';

async function queue(selected, deduction) {
  let stored;
  const client = { query: async (sql, args) => {
    if (sql.includes('INSERT INTO crm.sms_messages')) {
      stored = args[6];
      return { rows: [{ id: 'fixture-message' }] };
    }
    return { rows: [{ ...snapshot, ...selected }] };
  } };
  const result = await queueApprovedPostVisit(client, 'fixture-shop', {
    appointmentId: 'fixture-appointment', cardId: 'fixture-card', deduction,
  });
  return { result, stored };
}

test('post-visit SMS: amount uses current primary pass and confirmed amount balance; sessions uses current amount balance', async () => {
  const amount = await queue({ template_body: '{예약 날짜·시간} / ' + holdings }, { kind: 'amount', amount: 10000, walletBalance: 65000 });
  assert.deepEqual(amount.result, { outcome: 'queued', messageId: 'fixture-message' });
  assert.equal(amount.stored, '11월 25일(수) 오후 4시 30분 / 대표 관리권 / 6회 / 65,000원' + FOOTER);
  const sessions = await queue({ template_body: holdings }, { kind: 'sessions', sessions: 1, remainingSessions: 0, passName: '차감 관리권' });
  assert.equal(sessions.stored, '차감 관리권 / 0회 / 75,000원' + FOOTER);
});

test('post-visit SMS: existing outbox wins; an absent pass stays missing', async () => {
  const deduction = { kind: 'amount', amount: 10000, walletBalance: 65000 };
  assert.deepEqual((await queue({ already_queued: true }, deduction)).result, { outcome: 'already_queued' });
  const missing = await queue({ template_body: '{남은 횟수}', primary_pass_remaining: null }, deduction);
  assert.deepEqual(missing, {
    result: { outcome: 'needs_input', reason: 'invalid_template', templateCode: 'MISSING_VARIABLE' },
    stored: undefined,
  });
});

test('post-visit SMS: midnight in the shop timezone is stored as 오전 12시', async () => {
  const result = await queue({
    start_at: new Date('2026-11-25T15:00:00Z'),
    timezone: 'Asia/Seoul',
    template_body: '{예약 날짜·시간}',
  }, { kind: 'none' });
  assert.deepEqual(result.result, { outcome: 'queued', messageId: 'fixture-message' });
  assert.equal(result.stored, '11월 26일(목) 오전 12시' + FOOTER);
});

test('post-visit SMS: an empty menu turns a {메뉴} template into the default thanks (D-123)', async () => {
  for (const menu_name_snapshot of [null, '  ']) {
    const result = await queue({ template_body: '{메뉴} / ' + holdings, menu_name_snapshot }, { kind: 'amount', amount: 10000, walletBalance: 65000 });
    assert.deepEqual(result, {
      result: { outcome: 'queued', messageId: 'fixture-message' },
      stored: '[합성 매장] 합성님, 방문 감사합니다.' + FOOTER,
    });
  }
  const kept = await queue({ template_body: '{메뉴} 감사', menu_name_snapshot: '합성 관리' }, { kind: 'none' });
  assert.equal(kept.stored, '합성 관리 감사' + FOOTER);
});

test('post-visit SMS: without the owner contact phone nothing is queued (M7-R14)', async () => {
  const result = await queue({ template_body: holdings, owner_contact_phone: null }, { kind: 'none' });
  assert.deepEqual(result, { result: { outcome: 'skipped', reason: 'missing_owner_phone' }, stored: undefined });
  // 손님 번호도 비면 손님 번호 쪽이 먼저다 — 연락처 채우기 카드(D-121)가 생겨야 한다.
  const both = await queue({ template_body: holdings, owner_contact_phone: null, phone: null }, { kind: 'none' });
  assert.deepEqual(both.result, { outcome: 'needs_input', reason: 'missing_phone' });
});
