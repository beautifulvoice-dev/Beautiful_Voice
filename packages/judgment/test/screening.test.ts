// A3 선별 테스트. 글·이름·번호는 모두 합성이다(실제 손님·업체 연락 아님).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasBookingWord, screenContact, type ScreeningInput } from '../src/screening.ts';

const input = (fields: Partial<ScreeningInput>): ScreeningInput => ({
  channel: 'sms', direction: 'inbound', text: '안녕하세요', senderLabel: null, sensitiveRedacted: false,
  knownCustomer: false, isSavedContact: false, hasOpenCard: false, kakaoGroupChat: null,
  recentSystemSmsBodies: [], menuNames: ['윤곽관리', '수분관리'], ...fields,
});
const reason = (fields: Partial<ScreeningInput>) => {
  const result = screenContact(input(fields));
  return result.action === 'close' ? `${result.status}:${result.filterReason}` : result.action;
};

describe('AC-AGT-1 민감 글 — 수집이 가린 글은 어떤 길로도 모델에 가지 않는다', () => {
  it('등록 고객이어도, 원장 발신이어도 닫는다', () => {
    assert.equal(reason({ sensitiveRedacted: true, knownCustomer: true }), 'ignored:sensitive_redacted');
    assert.equal(reason({ sensitiveRedacted: true, direction: 'outbound', text: '내일 3시' }), 'ignored:sensitive_redacted');
  });
});

describe('AC-AGT-2 스팸 6종 — 사유가 하나로 찍히고 모델 0', () => {
  const cases: [string, Partial<ScreeningInput>, string][] = [
    ['재난', { senderLabel: '#CMAS#', text: '[긴급재난] 합성시 일대 한파 경보' }, 'spam_public_alert'],
    ['통신사', { senderLabel: 'SKT', text: '이번 달 요금 안내입니다' }, 'spam_carrier'],
    ['택배', { senderLabel: '대한통운', text: '고객님의 상품이 배송 완료되었습니다' }, 'spam_delivery'],
    ['택배 양식(번호 발신)', { senderLabel: '15880000', text: '운송장번호 1234-5678-9012 상품 집하 안내' }, 'spam_delivery'],
    ['쇼핑', { senderLabel: '쿠팡', text: '주문하신 상품이 도착했어요' }, 'spam_shopping'],
    ['금융', { senderLabel: '합성은행', text: '이번 달 이용 내역 안내' }, 'spam_finance'],
    ['대출', { text: '최저 금리 대출 한도 조회하세요' }, 'spam_finance'],
    ['광고', { text: '(광고) 겨울 세일 무료수신거부 080-000-0000' }, 'spam_regex'],
  ];
  for (const [name, fields, want] of cases) {
    it(name, () => assert.equal(reason(fields), `ignored:${want}`));
  }

  it('손님 말투의 예약 문의는 택배·카드 낱말이 있어도 스팸이 아니다', () => {
    assert.equal(reason({ text: '택배 받고 바로 갈게요 예약 가능할까요?' }), 'judge');
    assert.equal(reason({ senderLabel: '010-0000-0000', text: '카드 결제 되나요? 내일 관리 예약하려고요' }), 'judge');
  });

  it('등록 고객의 글은 [광고]가 붙은 것만 스팸이다', () => {
    assert.equal(reason({ knownCustomer: true, text: '오늘 택배 배송 완료됐다네요 ㅎㅎ' }), 'judge');
    assert.equal(reason({ knownCustomer: true, text: '[광고] 합성 쇼핑몰 세일' }), 'ignored:spam_regex');
  });
});

describe('AC-AGT-3 메아리 — 우리 시스템이 보낸 문자가 다시 잡힘', () => {
  const sent = '[합성뷰티] 12/19(토) 14:00 예약이 확정되었습니다.';
  it('같은 본문이면 [Web발신]·띄어쓰기가 달라도 echo', () => {
    assert.equal(reason({ text: `[Web발신]\n${sent}`, recentSystemSmsBodies: [sent] }), 'ignored:echo');
    assert.equal(reason({ direction: 'outbound', text: sent.replace(/ /g, '  '), recentSystemSmsBodies: [sent] }), 'ignored:echo');
  });
  it('원장이 자기 번호로 비슷한 글을 직접 보낸 것은 메아리가 아니다', () => {
    assert.equal(reason({ direction: 'outbound', text: '토요일 2시로 확정해 드렸어요~', recentSystemSmsBodies: [sent] }), 'judge');
  });
});

describe('원장 발신 — 날짜·시각 근거가 있을 때만 판정, 나머지는 맥락', () => {
  it('"네~~"는 맥락으로 남는다', () => assert.equal(reason({ direction: 'outbound', text: '네~~' }), 'context:outbound_context'));
  it('"토요일 2시 어떠세요?"는 판정한다', () => {
    assert.deepEqual(screenContact(input({ direction: 'outbound', text: '토요일 2시 어떠세요?' })), { action: 'judge', why: 'owner_schedule' });
  });
  it('대표 번호로 보낸 글은 시각이 있어도 맥락으로만 남는다 — 전달해 준 사람의 예약이 아니다', () =>
    assert.equal(reason({ direction: 'outbound', text: '토요일 2시로 바꿨다고 전해 주세요', relayNumber: true }), 'context:outbound_context'));
});

describe('카카오 (AC-AGT-4, I-56)', () => {
  it('단체방은 닫는다. 알 수 없으면(null) 1:1로 본다', () => {
    assert.equal(reason({ channel: 'kakao', kakaoGroupChat: true, text: '내일 예약 가능?' }), 'ignored:kakao_group');
    assert.equal(reason({ channel: 'kakao', kakaoGroupChat: null, text: '내일 예약 가능?' }), 'judge');
  });
  it('예약 단서도 대기 카드도 없는 1:1 글은 kakao_no_booking_clue', () => {
    assert.equal(reason({ channel: 'kakao', text: 'ㅋㅋㅋ 그 영상 봤어?' }), 'ignored:kakao_no_booking_clue');
  });
  it('같은 카카오 대화의 대기 카드가 있으면 짧은 답도 판정으로 보낸다', () => {
    assert.equal(reason({ channel: 'kakao', hasOpenCard: true, text: '넵' }), 'judge');
  });
});

describe('AC-ING-8 저장된 비고객 — 예약 낱말이나 대기 카드가 있을 때만 판정', () => {
  it('낱말이 없으면 saved_non_customer_private로 닫는다', () => {
    assert.equal(reason({ isSavedContact: true, text: '엄마 오늘 저녁 뭐 먹어?' }), 'judge'); // "오늘·저녁"은 관문 낱말
    assert.equal(reason({ isSavedContact: true, text: '그 책 다 읽었어?' }), 'ignored:saved_non_customer_private');
  });
  it('대기 카드에 이어지면 낱말이 없어도 판정한다', () => {
    assert.equal(reason({ isSavedContact: true, hasOpenCard: true, text: '그걸로 할게' }), 'judge');
  });
});

describe('모르는 번호의 낱말 관문 — 넓게 잡고, 등록 고객에게는 쓰지 않는다 (설계 1-1절 ②)', () => {
  it('파일럿이 놓친 말투도 지나간다', () => {
    for (const text of ['혹시 주말에 자리 있을까요', '윤곽관리 받아 보고 싶은데요', '12/22 괜찮으세요', '가격이 어떻게 되는지 궁금해요', '목요일 저녁 비어 있나요']) {
      assert.equal(reason({ text }), 'judge', text);
    }
  });
  it('낱말이 없으면 keyword_gate_no_llm', () => assert.equal(reason({ text: '잘 지내시죠 ㅎㅎ' }), 'ignored:keyword_gate_no_llm'));
  it('등록 고객은 낱말이 없어도 판정한다 — "5분 늦어요"·"주차 되나요"를 지우지 않는다 (T-09·T-10)', () => {
    assert.deepEqual(screenContact(input({ knownCustomer: true, text: '조금 막혀서요ㅠ' })), { action: 'judge', why: 'known_customer' });
    assert.equal(reason({ knownCustomer: true, text: '5분 늦을 것 같아요ㅠㅠ' }), 'judge');
  });
  it('반응 알림은 대기 카드가 없으면 닫는다', () => {
    assert.equal(reason({ text: '"내일 3시 가능해요"에 하트 표시함' }), 'ignored:keyword_gate_no_llm');
    assert.equal(reason({ hasOpenCard: true, text: '"내일 3시 가능해요"에 하트 표시함' }), 'judge');
  });
});

describe('네이버', () => {
  it('리포트·리뷰는 닫고, 예약 알림은 네이버 규칙(A8)으로 보낸다', () => {
    assert.equal(reason({ channel: 'naver', text: '주간 리포트가 발행되었습니다' }), 'ignored:naver_non_booking');
    assert.equal(reason({ channel: 'naver', text: '새 예약이 접수되었습니다. 12.19(토) 14:00' }), 'naver_rules');
  });
});

describe('낱말 관문 함수', () => {
  it('메뉴 이름은 띄어쓰기와 상관없이 낱말로 센다. 빈 이름은 무시한다', () => {
    assert.equal(hasBookingWord('수분 관리요', []), true);
    assert.equal(hasBookingWord('합성펌 하고 싶어', ['합성 펌']), true);
    assert.equal(hasBookingWord('그냥요', ['  ']), false);
    assert.equal(hasBookingWord('', ['윤곽관리']), false);
  });
});
