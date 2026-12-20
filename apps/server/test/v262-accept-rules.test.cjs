const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  readAcceptBody, planAcceptance, notCleanReasons, classifyCardAcceptance, phoneAsName,
} = require('../dist/actions/accept/booking-accept-rules.js');

// S05 예약 등록 카드 수락의 순수 판정(계약 actions.openapi.yaml /accept). 합성 값만 쓴다.
const MENU = '00000000-0000-4000-8000-00000000000a';
const OTHER_MENU = '00000000-0000-4000-8000-00000000000b';
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';
const START = '2027-03-02T05:00:00.000Z'; // 서울 14:00
const card = (values = {}) => ({
  startAt: START, durationMin: null, menuId: MENU, menuText: null, menuCheck: false, timeCheck: null, nameMismatch: null,
  customer: { id: null, name: '합성 손님', phone: '01011112222' }, ...values,
});
const body = (values = {}) => ({ cardVersion: 1, changes: {}, clearedBlanks: [], acceptSurface: 'web', ...values });

function fails(run, status, code, details) {
  assert.throws(run, (error) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (details) assert.deepEqual(error.details, details);
    return true;
  });
}

test('본문 모양: 모르는 칸·잘못된 값은 422 INVALID, 번호는 숫자만으로 맞춘다', () => {
  const read = readAcceptBody({ cardVersion: 2, changes: { customerPhone: '010-1111-2222', startAt: '2027-03-02T14:00:00+09:00' }, acceptSurface: 'app' }, 'accept');
  assert.deepEqual(read, { cardVersion: 2, changes: { customerPhone: '01011112222', startAt: START }, clearedBlanks: [], acceptSurface: 'app' });
  fails(() => readAcceptBody({ cardVersion: 1, changes: {}, acceptSurface: 'phone' }, 'accept'), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'acceptSurface', code: 'INVALID' }] });
  fails(() => readAcceptBody({ cardVersion: 0, changes: { status: 'x' }, acceptSurface: 'web', clearedBlanks: ['menu', 'menu'] }, 'accept'),
    422, 'VALIDATION_FAILED', { fields: [
      { field: 'cardVersion', code: 'INVALID' }, { field: 'changes.status', code: 'INVALID' }, { field: 'clearedBlanks', code: 'INVALID' }] });
  // 미리 보기 본문에는 acceptSurface·clearedBlanks가 없다(계약 BookingAcceptPreviewRequest).
  fails(() => readAcceptBody({ cardVersion: 1, changes: {}, clearedBlanks: [] }, 'preview'), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'clearedBlanks', code: 'INVALID' }] });
  assert.deepEqual(readAcceptBody({ cardVersion: 1, changes: {} }, 'preview'), { cardVersion: 1, changes: {}, clearedBlanks: [] });
});

test('startAt은 달력에 있는 날짜만 받는다(평년 2/29·2/30은 넘겨 받지 않고 422)', () => {
  const accept = (startAt) => readAcceptBody({ cardVersion: 1, changes: { startAt }, acceptSurface: 'web' }, 'accept');
  for (const startAt of ['2027-02-29T05:00:00Z', '2027-02-30T05:00:00Z', '2027-04-31T05:00:00Z', '2027-03-02T24:00:00Z']) {
    fails(() => accept(startAt), 422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'INVALID' }] });
  }
  assert.equal(accept('2028-02-29T05:00:00Z').changes.startAt, '2028-02-29T05:00:00.000Z'); // 윤년 2/29는 받는다
});

test('시간 확인 카드는 고른 시각이 있어야 하고, 대상 고르기는 등록 카드에 없다', () => {
  const timeCheck = card({ startAt: null, timeCheck: { ruleStartAt: START, modelStartAt: '2027-03-03T05:00:00.000Z' } });
  fails(() => planAcceptance(timeCheck, body({ targetAppointmentId: CUSTOMER })), 422, 'VALIDATION_FAILED', { fields: [
    { field: 'targetAppointmentId', code: 'NOT_ALLOWED' }, { field: 'startAt', code: 'REQUIRED' }] });
  assert.equal(planAcceptance(timeCheck, body({ changes: { startAt: START } })).startAt, START);
});

test('기존 고객 카드: 이름·번호는 잠기고(CUSTOMER_LOCKED) 빈 번호만 채운다', () => {
  const linked = card({ customer: { id: CUSTOMER, name: '기존 손님', phone: '01055556666' } });
  fails(() => planAcceptance(linked, body({ changes: { customerName: '새 이름', customerPhone: '01099998888' } })), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'customerName', code: 'CUSTOMER_LOCKED' }, { field: 'customerPhone', code: 'CUSTOMER_LOCKED' }] });
  const noPhone = card({ customer: { id: CUSTOMER, name: '기존 손님', phone: null } });
  assert.equal(planAcceptance(noPhone, body({ changes: { customerPhone: '01099998888' } })).customerPhone, '01099998888');
  // 기존 고객의 이름은 빈 칸이 아니다.
  fails(() => planAcceptance(noPhone, body({ clearedBlanks: ['customerName', 'customerPhone'] })), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'clearedBlanks', code: 'NOT_BLANK' }] });
});

test('빈 칸: 확인하지 않은 칸은 blanks로, 채우면서 비우면 BOTH_FILLED_AND_CLEARED, 빈 칸 아닌 칸을 비우면 NOT_BLANK', () => {
  const blank = card({ menuId: null, customer: { id: null, name: null, phone: '01011112222' } });
  assert.deepEqual(planAcceptance(blank, body()).blanks, ['customerName', 'menu']);
  assert.deepEqual(planAcceptance(blank, body({ changes: { menuId: MENU }, clearedBlanks: ['customerName'] })).blanks, []);
  fails(() => planAcceptance(blank, body({ changes: { menuId: MENU }, clearedBlanks: ['menu', 'customerPhone'] })), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'clearedBlanks', code: 'BOTH_FILLED_AND_CLEARED' }, { field: 'clearedBlanks', code: 'NOT_BLANK' }] });
  const cleared = planAcceptance(blank, body({ clearedBlanks: ['customerName', 'menu'] }));
  assert.deepEqual([cleared.nameCleared, cleared.customerName, cleared.menuId], [true, null, null]);
  // 이름·번호를 둘 다 비우면 고객을 만들 수 없다(D-81).
  const nobody = card({ customer: { id: null, name: null, phone: null } });
  fails(() => planAcceptance(nobody, body({ clearedBlanks: ['customerName', 'customerPhone'] })), 422, 'VALIDATION_FAILED',
    { fields: [{ field: 'customerName', code: 'REQUIRED' }] });
});

test('메뉴 확인(D-163·D-164): 추천 메뉴는 한 번 눌러야, 못 맞춘 메뉴는 고르거나 비워야 — 비우면 적힌 이름을 메모에', () => {
  const recommended = card({ menuCheck: true, menuText: '페이스' });
  fails(() => planAcceptance(recommended, body()), 422, 'VALIDATION_FAILED', { fields: [{ field: 'menuId', code: 'REQUIRED' }] });
  assert.equal(planAcceptance(recommended, body({ changes: { menuId: MENU } })).menuId, MENU);
  const unmatched = card({ menuId: null, menuCheck: true, menuText: '등 마사지' });
  assert.deepEqual(planAcceptance(unmatched, body()).blanks, ['menu']);
  const emptied = planAcceptance(unmatched, body({ changes: { memo: ' 조용히 ' }, clearedBlanks: ['menu'] }));
  assert.equal(emptied.memo, '조용히\n연락에 적힌 시술명: 등 마사지');
  assert.equal(planAcceptance(unmatched, body({ changes: { menuId: OTHER_MENU } })).memo, null, '메뉴를 고르면 메모에 남기지 않는다');
});

test('확정 문자 끄기·메모는 그대로 전달된다', () => {
  const plan = planAcceptance(card(), body({ changes: { sendConfirmation: false, memo: '합성 메모' } }));
  assert.deepEqual([plan.sendConfirmation, plan.memo, plan.blanks], [false, '합성 메모', []]);
});

test('알림 수락: 깨끗한 카드만 — 메뉴가 빈 카드는 menuId 하나만 바꿀 수 있다', () => {
  assert.deepEqual(notCleanReasons(card({ menuId: null }), { menuId: MENU }, []), []);
  assert.deepEqual(notCleanReasons(card(), { menuId: OTHER_MENU }, []), ['CHANGES']);
  const messy = card({ startAt: null, timeCheck: { ruleStartAt: START, modelStartAt: null }, menuCheck: true,
    customer: { id: null, name: null, phone: '01011112222' } });
  assert.deepEqual(notCleanReasons(messy, { memo: 'x' }, [{ code: 'OVERLAP_APPOINTMENT', relatedIds: [] }]),
    ['WARNINGS', 'BLANKS', 'TIME_CHECK', 'CHANGES', 'MENU_CHECK']);
});

test('그대로 / 고쳐서 수락: 빈 칸 채우기는 그대로, 값이 있던 시각·메뉴를 바꾸면 고쳐서, 처음 보는 손님을 다른 고객에 붙이면 손님 고침', () => {
  const final = { customerId: CUSTOMER, startAt: START, durationMin: 60, menuId: MENU };
  assert.deepEqual(classifyCardAcceptance(card({ menuId: null }), {}, final, 'Asia/Seoul').editedFields, []);
  const moved = classifyCardAcceptance(card(), { startAt: '2027-03-02T06:00:00.000Z', menuId: OTHER_MENU },
    { ...final, startAt: '2027-03-02T06:00:00.000Z', menuId: OTHER_MENU }, 'Asia/Seoul');
  assert.deepEqual([moved.outcome, moved.editedFields], ['edited', ['time', 'menu']]);
  assert.deepEqual(moved.seen, { customer: { kind: 'candidate' }, date: '2027-03-02', time: '14:00', durationMin: null, menuId: MENU });
  assert.deepEqual(classifyCardAcceptance(card(), { customerId: CUSTOMER }, final, 'Asia/Seoul').editedFields, ['customer'], 'D-137');
  assert.deepEqual(classifyCardAcceptance(card(), { customerPhone: '01099998888' }, final, 'Asia/Seoul').editedFields, ['customer'],
    '이미 적힌 번호를 고침');
  const linked = card({ customer: { id: CUSTOMER, name: '기존', phone: '01055556666' } });
  assert.equal(classifyCardAcceptance(linked, {}, final, 'Asia/Seoul').outcome, 'as_is');
});

test('이름 없는 손님의 표시 이름은 번호(미-M6-8 권장)', () => {
  assert.equal(phoneAsName('01011112222'), '010-1111-2222');
  assert.equal(phoneAsName('0212345678'), '02-1234-5678');
  assert.equal(phoneAsName('0311234567'), '031-123-4567');
});
