// 24시간 되돌리기 문자 정리의 경고 만들기(설계 24 §5-5) — DB 없이. 취소한 것 → BOOKING_SMS_CANCELLED, 나간 것 → BOOKING_SMS_ALREADY_SENT.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { revertSmsWarnings } = require('../dist/sms/booking-revert-sms.js');

test('문자가 없으면 경고도 없다', () => {
  assert.deepEqual(revertSmsWarnings([]), []);
});

test('취소한 것과 나간 것을 코드별로 모으고, DB가 준 순서를 지킨다', () => {
  const rows = [
    { message_id: 'm1', outcome: 'already_sent' },
    { message_id: 'm2', outcome: 'cancelled' },
    { message_id: 'm3', outcome: 'cancelled' },
  ];
  assert.deepEqual(revertSmsWarnings(rows), [
    { code: 'BOOKING_SMS_CANCELLED', relatedIds: ['m2', 'm3'] },
    { code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: ['m1'] },
  ]);
});

test('나간 것만 있으면 BOOKING_SMS_ALREADY_SENT 하나(새 문자·카드 없음)', () => {
  assert.deepEqual(revertSmsWarnings([{ message_id: 'm1', outcome: 'already_sent' }]),
    [{ code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: ['m1'] }]);
});

test('취소 문자 카드를 만들었으면 BOOKING_SMS_ALREADY_SENT 대신 CANCEL_SMS_CARD_CREATED(카드 id) — D-143', () => {
  const rows = [
    { message_id: 'm1', outcome: 'already_sent' },
    { message_id: 'm2', outcome: 'cancelled' },
  ];
  assert.deepEqual(revertSmsWarnings(rows, 'card-1'), [
    { code: 'BOOKING_SMS_CANCELLED', relatedIds: ['m2'] },
    { code: 'CANCEL_SMS_CARD_CREATED', relatedIds: ['card-1'] },
  ]);
});
