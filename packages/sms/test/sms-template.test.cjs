const assert = require('node:assert/strict');
const { test } = require('node:test');
const sms = require('../src/index.ts');
const { ALLOWED, validateSmsTemplate } = sms;
// 꼬리말(원장 연락 번호)은 모든 문자에 붙는다. 다른 규칙을 보는 테스트는 합성 번호를 기본으로 넣는다.
const FOOTER = '\n문의 010-0000-0000'; // 19바이트
const renderSmsTemplate = (slot, body, values) => sms.renderSmsTemplate(slot, body, { ownerContactPhone: '01000000000', ...values });
test('validates the four template slots and reports editor offsets', () => {
  assert.ok(ALLOWED.post_session.includes('deductedSessions'));
  for (const slot of ['pre_visit', 'post_session', 'post_amount', 'post_general']) {
    assert.equal(validateSmsTemplate(slot, '{고객 이름} {매장 이름} {매장 위치·링크} {예약 날짜·시간} {메뉴}').ok, true);
  }
  assert.equal(validateSmsTemplate('pre_visit', '{횟수권 이름} {지갑 잔액} {남은 횟수}').ok, true);
  assert.equal(validateSmsTemplate('post_amount', '{오늘 차감 금액}').ok, true);
  assert.equal(validateSmsTemplate('post_session', '{오늘 차감 횟수}').ok, true);
  assert.deepEqual(validateSmsTemplate('post_general', '문자 {지갑 잔액}').error,
    { code: 'DISALLOWED_VARIABLE', variable: '지갑 잔액', index: 3 });
  assert.deepEqual(validateSmsTemplate('post_amount', '{오늘 차감 횟수}').error,
    { code: 'DISALLOWED_VARIABLE', variable: '오늘 차감 횟수', index: 0 });
  assert.deepEqual(validateSmsTemplate('pre_visit', '안녕 {모르는 값}').error,
    { code: 'UNKNOWN_VARIABLE', variable: '모르는 값', index: 3 });
  assert.deepEqual(validateSmsTemplate('pre_visit', '문자 {고객 이름').error,
    { code: 'INVALID_BRACES', index: 3, field: 'body' });
  assert.deepEqual(validateSmsTemplate('pre_visit', ' \n ').error, { code: 'EMPTY_BODY' });
});

test('renders braces once, formats KST time, and keeps replacement values literal', () => {
  const text = '{{고객 이름}} / {고객 이름} / {예약 날짜·시간}';
  const result = renderSmsTemplate('pre_visit', text, {
    customerName: '{별명}',
    appointmentStart: new Date('2026-11-26T05:30:00Z'),
    shopName: '합성 매장',
  });
  assert.equal(result.value.body, '{고객 이름} / {별명} / 11월 26일(목) 오후 2시 30분' + FOOTER);
  assert.equal(renderSmsTemplate('pre_visit', '{예약 날짜·시간}', {
    appointmentStart: new Date('2026-11-26T05:00:00Z'),
  }).value.body, '11월 26일(목) 오후 2시' + FOOTER);
});

test('uses the shop timezone, including changes to the local date', () => {
  const appointmentStart = new Date('2026-11-26T00:30:00Z');
  const render = (timezone) => renderSmsTemplate('pre_visit', '{예약 날짜·시간}', { appointmentStart, timezone });
  assert.equal(render('Asia/Seoul').value.body, '11월 26일(목) 오전 9시 30분' + FOOTER);
  assert.equal(render('America/Los_Angeles').value.body, '11월 25일(수) 오후 4시 30분' + FOOTER);
  assert.equal(render('Invalid/Timezone').error.code, 'INVALID_VARIABLE_VALUE');
});

test('renders midnight and noon as Korean twelve-hour time', () => {
  const render = (utc) => renderSmsTemplate('pre_visit', '{예약 날짜·시간}', {
    appointmentStart: new Date(utc), timezone: 'Asia/Seoul',
  }).value.body;
  assert.equal(render('2026-11-25T15:00:00Z'), '11월 26일(목) 오전 12시' + FOOTER);
  assert.equal(render('2026-11-26T03:00:00Z'), '11월 26일(목) 오후 12시' + FOOTER);
});

test('requires nonempty values and positive deductions while returning negative balance warnings', () => {
  assert.deepEqual(renderSmsTemplate('pre_visit', '{고객 이름}', { customerName: '  ' }).error,
    { code: 'MISSING_VARIABLE', variable: '고객 이름', index: 0 });
  for (const deductedAmount of [-1, 0, 2.5]) {
    assert.equal(renderSmsTemplate('post_amount', '{오늘 차감 금액}', { deductedAmount }).error.code, 'INVALID_VARIABLE_VALUE');
  }
  assert.equal(renderSmsTemplate('post_session', '{오늘 차감 횟수}', { deductedSessions: 0 }).error.code, 'INVALID_VARIABLE_VALUE');
  const result = renderSmsTemplate('post_amount', '{오늘 차감 금액} / {지갑 잔액} / {남은 횟수} / {지갑 잔액}', {
    deductedAmount: 50000, walletBalance: -30000, remainingSessions: -1,
  });
  assert.equal(result.value.body, '50,000원 / -30,000원 / -1회 / -30,000원' + FOOTER);
  assert.deepEqual(result.value.negativeBalances, ['walletBalance', 'remainingSessions']);
});

test('enforces KS X 1001 and checks the rendered result again', () => {
  assert.equal(validateSmsTemplate('pre_visit', '가A').value.byteLength, 3 + 19);
  for (const character of ['😀', '힣', '\0']) {
    assert.deepEqual(validateSmsTemplate('pre_visit', '가' + character).error,
      { code: 'UNSUPPORTED_CHAR', field: 'body', index: 1 });
  }
  assert.deepEqual(renderSmsTemplate('pre_visit', '안녕 {고객 이름}', { customerName: '고객😀' }).error,
    { code: 'UNSUPPORTED_CHAR', field: 'body', index: 5 });
  assert.deepEqual(renderSmsTemplate('pre_visit', '{고객 이름}', { customerName: '가'.repeat(1001) }).error,
    { code: 'BODY_TOO_LONG', field: 'body', index: 1000, byteLength: 2021, maxBytes: 2000 });
});

test('uses 90B for SMS, 2000B as the body ceiling, and limits LMS titles to 40 bytes (footer included)', () => {
  const shopName = '가'.repeat(41);
  const ninety = renderSmsTemplate('post_general', '가'.repeat(35) + 'A', { shopName });
  assert.deepEqual([ninety.value.byteLength, ninety.value.messageType], [90, 'SMS']);
  const ninetyOne = renderSmsTemplate('post_general', '가'.repeat(36), { shopName });
  assert.deepEqual([ninetyOne.value.byteLength, ninetyOne.value.messageType, ninetyOne.value.title], [91, 'LMS', '가'.repeat(20)]);
  assert.equal(renderSmsTemplate('post_general', 'A'.repeat(91), {}).error.code, 'MISSING_TITLE');
  assert.deepEqual(renderSmsTemplate('post_general', 'A'.repeat(91), { shopName: '합성😀' }).error,
    { code: 'UNSUPPORTED_CHAR', field: 'title', index: 2 });
  assert.equal(renderSmsTemplate('post_general', 'A' + '가'.repeat(990), { shopName }).value.byteLength, 2000);
  assert.deepEqual(validateSmsTemplate('post_general', 'A' + '가'.repeat(1001)).error,
    { code: 'BODY_TOO_LONG', field: 'body', index: 1000, byteLength: 2003, maxBytes: 2000 });
});

test('appends the owner contact footer to every message and blocks rendering without it (M7-R1, M7-R14)', () => {
  assert.deepEqual(sms.renderSmsTemplate('post_general', '안녕', {}).error,
    { code: 'MISSING_VARIABLE', variable: '원장 연락 번호', index: 2 });
  assert.equal(renderSmsTemplate('post_general', '안녕', { ownerContactPhone: ' ' }).error.code, 'MISSING_VARIABLE');
  assert.equal(renderSmsTemplate('post_general', '안녕', { ownerContactPhone: '1234' }).error.code, 'INVALID_VARIABLE_VALUE');
  assert.equal(renderSmsTemplate('post_general', '안녕', { ownerContactPhone: '0200000000' }).value.body, '안녕\n문의 02-0000-0000');
  assert.equal(renderSmsTemplate('post_general', '안녕', { ownerContactPhone: '0310000000' }).value.body, '안녕\n문의 031-000-0000');
  for (const slot of ['pre_visit', 'post_session', 'post_amount', 'post_general']) {
    assert.equal(renderSmsTemplate(slot, '전화 {원장 연락 번호}', {}).value.body, '전화 010-0000-0000' + FOOTER);
  }
});

test('checks template length with the longest footer when saving (D4)', () => {
  assert.equal(validateSmsTemplate('post_general', 'A' + '가'.repeat(990)).value.byteLength, 2000);
  assert.deepEqual(validateSmsTemplate('post_general', '가'.repeat(991)).error,
    { code: 'BODY_TOO_LONG', field: 'body', index: 991, byteLength: 2001, maxBytes: 2000 });
});

// D-123: 빈 메뉴 예약에 원장 양식의 {메뉴}가 걸리면 그 문자만 정본 91.1 기본 문구로 보낸다.
const visit = { customerName: '합성 손님', shopName: '합성 매장', appointmentStart: new Date('2026-11-26T05:00:00Z') };

test('replaces only a template that uses {메뉴} with the default when the menu is empty (D-123)', () => {
  for (const menuName of [null, undefined, '  ']) {
    assert.equal(renderSmsTemplate('pre_visit', '{고객 이름}님 {메뉴} 안내', { ...visit, menuName }).value.body,
      '[합성 매장] 합성 손님님, 11월 26일(목) 오후 2시 약속이세요. 감사합니다.' + FOOTER);
  }
  for (const slot of ['post_session', 'post_amount', 'post_general']) {
    assert.equal(renderSmsTemplate(slot, '{메뉴} 고생하셨어요', visit).value.body,
      '[합성 매장] 합성 손님님, 방문 감사합니다.' + FOOTER);
  }
  // {메뉴}가 없는 원장 문구는 그대로 나간다.
  assert.equal(renderSmsTemplate('pre_visit', '{고객 이름}님 내일 봬요', visit).value.body, '합성 손님님 내일 봬요' + FOOTER);
  // 메뉴가 있으면 원장 양식 그대로다.
  assert.equal(renderSmsTemplate('pre_visit', '{메뉴} 안내', { ...visit, menuName: '합성 관리' }).value.body, '합성 관리 안내' + FOOTER);
});

test('keeps template errors and other missing values when the menu is empty (D-123)', () => {
  // 1a. {{메뉴}}는 변수가 아니라 글자다.
  assert.equal(renderSmsTemplate('pre_visit', '{{메뉴}} 안내', visit).value.body, '{메뉴} 안내' + FOOTER);
  // 1b·1c. 양식 오류는 기본 문구로 가리지 않는다.
  assert.deepEqual(renderSmsTemplate('pre_visit', '{메뉴} 안내 {', visit).error, { code: 'INVALID_BRACES', index: 8, field: 'body' });
  assert.deepEqual(renderSmsTemplate('pre_visit', '{메뉴} {모르는 값}', visit).error,
    { code: 'UNKNOWN_VARIABLE', variable: '모르는 값', index: 5 });
  // 바꾼 기본 문구에도 이름·원장 번호 검사는 그대로다.
  assert.deepEqual(renderSmsTemplate('pre_visit', '{메뉴}', { ...visit, customerName: ' ' }).error,
    { code: 'MISSING_VARIABLE', variable: '고객 이름', index: 10 });
  assert.equal(renderSmsTemplate('post_general', '{메뉴}', { ...visit, ownerContactPhone: ' ' }).error.variable, '원장 연락 번호');
});

test('default templates are valid, use only the four 91.1 variables, and fit in one SMS (D-116)', () => {
  const four = /^\{(매장 이름|고객 이름|예약 날짜·시간)\}$/u;
  for (const [slot, body] of Object.entries(sms.DEFAULT_SMS_TEMPLATES)) {
    assert.equal(validateSmsTemplate(slot, body).ok, true, slot);
    for (const [token] of body.matchAll(/\{[^{}]*\}/gu)) assert.match(token, four, slot);
    // 확정 문구(부록 91.1, 등록·변경)는 이 예시 값에서 90바이트를 넘는다 — 문구는 PM 확정본 그대로 두고 LMS를 허용한다.
    if (!slot.startsWith('confirm_')) assert.equal(renderSmsTemplate(slot, body, visit).value.messageType, 'SMS', slot);
    else assert.equal(renderSmsTemplate(slot, body, visit).ok, true, slot);
  }
});

test('변경 확정 문구는 매장 이름·고객 이름·예약 날짜·시간 셋만 쓴다 (2.6.2 웹 명세 2.7)', () => {
  assert.equal(validateSmsTemplate('confirm_change', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간}').ok, true);
  const menu = validateSmsTemplate('confirm_change', '{고객 이름}님 {메뉴}');
  assert.equal(menu.ok, false);
  assert.equal(menu.error.code, 'DISALLOWED_VARIABLE');
});
