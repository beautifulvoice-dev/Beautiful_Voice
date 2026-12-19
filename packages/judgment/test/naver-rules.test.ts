import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readNaverNotification } from '../src/naver-rules.ts';

// 합성 이름·시술만.
const at = new Date('2026-12-15T03:00:00Z'); // 12/15 12:00 KST

describe('네이버 알림 규칙 읽기', () => {
  it('본문 꼴 확정: 이름·시술·시각(KST → UTC)', () => {
    assert.deepEqual(readNaverNotification('네이버 예약', '합성손님님, 젤네일, 2026.12.21.(월) 오후 6:00, 새로운 예약이 확정되었습니다.', at),
      { result: 'slot', kind: 'confirmed', name: '합성손님', menu: '젤네일', startAt: '2026-12-21T09:00:00.000Z', bookingRef: null });
  });

  it('신청 꼴과 제목 "예약신청"', () => {
    const r = readNaverNotification('예약신청', '가나다님, 속눈썹 펌, 2026.12.20.(일) 오전 10:30, 새로운 예약이 접수되었습니다.', at);
    assert.equal(r.result === 'slot' && r.kind, 'request');
    assert.equal(r.result === 'slot' && r.startAt, '2026-12-20T01:30:00.000Z');
  });

  it('[예약확정] 해 없는 날짜는 가장 가까운 해, 이름 없음', () => {
    const r = readNaverNotification('스마트플레이스', '[예약확정] 12월 21일 (월) 오후 06:00 젤네일', at);
    assert.deepEqual(r, { result: 'slot', kind: 'confirmed', name: null, menu: null, startAt: '2026-12-21T09:00:00.000Z', bookingRef: null });
    const jan = readNaverNotification('스마트플레이스', '[예약확정] 1월 3일 (토) 오후 2:00', at);
    assert.equal(jan.result === 'slot' && jan.startAt, '2027-01-03T05:00:00.000Z');
  });

  it('예약 번호가 보이면 같이 읽는다 — 실행기가 번호로 찾는다(#332 리뷰), 이름·시술은 그대로', () => {
    const r = readNaverNotification('네이버 예약', '합성손님님, 젤네일, 2026.12.21.(월) 오후 6:00, 새로운 예약이 접수되었습니다. 예약번호: 1234567', at);
    assert.deepEqual(r.result === 'slot' && [r.bookingRef, r.name, r.menu], ['1234567', '합성손님', '젤네일']);
    const spaced = readNaverNotification('', '[예약확정] 12월 21일 (월) 오후 06:00 젤네일 (예약 번호 A-98765)', at);
    assert.equal(spaced.result === 'slot' && spaced.bookingRef, 'A-98765');
    const short = readNaverNotification('', '[예약확정] 12월 21일 (월) 오후 06:00 예약번호 12', at);
    assert.equal(short.result === 'slot' && short.bookingRef, null, '4자보다 짧으면 번호로 보지 않음');
    const long = readNaverNotification('', `[예약확정] 12월 21일 (월) 오후 06:00 예약번호 ${'1'.repeat(65)}`, at);
    assert.equal(long.result === 'slot' && long.bookingRef, null, '64자를 넘으면 앞부분만 잘라 쓰지 않음');
    const max = readNaverNotification('', `[예약확정] 12월 21일 (월) 오후 06:00 예약번호 ${'1'.repeat(64)}`, at);
    assert.equal(max.result === 'slot' && max.bookingRef, '1'.repeat(64));
  });

  it('시술 이름의 "예약확정" 글자로 상태를 정하지 않는다 — 제목·상태 문장만(#332 리뷰)', () => {
    const r = readNaverNotification('예약신청', '가나다님, 예약확정 케어, 2026.12.20.(일) 오전 10:30, 새로운 예약이 접수되었습니다.', at);
    assert.deepEqual(r.result === 'slot' && [r.kind, r.menu], ['request', '예약확정 케어']);
    // 상태 문장이 없으면 제목 표식, 본문 중간 표식은 무시.
    const noSentence = readNaverNotification('예약신청', '가나다님, 예약확정 케어, 2026.12.20.(일) 오전 10:30', at);
    assert.equal(noSentence.result === 'slot' && noSentence.kind, 'request');
    // 제목·맨 앞 표식·상태 문장이 다 없고 본문 중간에만 있으면 종류를 모름(→ 모델 판정, 결과는 늘 카드).
    assert.deepEqual(readNaverNotification('네이버 예약', '가나다님, 예약확정 케어, 2026.12.20.(일) 오전 10:30', at), { result: 'unknown', why: 'no_kind' });
    // 상태 문장이 제목보다 앞선다.
    const both = readNaverNotification('예약신청', '가나다님, 커트, 2026.12.20.(일) 오전 10:30, 예약이 확정되었습니다.', at);
    assert.equal(both.result === 'slot' && both.kind, 'confirmed');
  });

  it('받은 날에서 180일 넘게 떨어지면 읽기 실패(#111-10)', () => {
    assert.deepEqual(readNaverNotification('', '합성님, 커트, 2027.08.01. 오후 1:00, 새로운 예약이 확정되었습니다.', at), { result: 'unknown', why: 'far_date' });
  });

  it('변경·취소 꼴', () => {
    const c = readNaverNotification('', '합성님, 커트, 2026.12.22.(화) 오후 3:00, 예약이 취소되었습니다.', at);
    assert.equal(c.result === 'slot' && c.kind, 'cancelled');
    const ch = readNaverNotification('', '합성님, 커트, 2026.12.23. 15:00, 예약이 변경되었습니다.', at);
    assert.equal(ch.result === 'slot' && ch.startAt, '2026-12-23T06:00:00.000Z');
  });

  it('날짜·시각 없으면 no_slot, 종류 없는 날짜 글·잘못된 날짜는 unknown', () => {
    assert.deepEqual(readNaverNotification('스마트플레이스', '부재중 콜이 있습니다.', at), { result: 'no_slot' });
    assert.deepEqual(readNaverNotification('', '12월 21일 오후 6:00 이벤트 안내', at), { result: 'unknown', why: 'no_kind' });
    assert.deepEqual(readNaverNotification('', '[예약확정] 2월 30일 오후 1:00', at), { result: 'unknown', why: 'bad_date' });
    assert.deepEqual(readNaverNotification('', '[예약확정] 날짜는 곧 알려드려요', at), { result: 'unknown', why: 'bad_date' });
  });
});
