// B3(S01) 문자·통화 공통 판정 결과 계약 테스트. 예시는 모두 합성이다(실제 손님·대화 아님).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { JUDGMENT_AGREEMENTS, JUDGMENT_KINDS, JUDGMENT_RESULT_JSON_SCHEMA, THREAD_STATES, parseJudgmentResult } from '../judgment.mts';

const action = (input) => ({
  key: 'a1', kind: 'booking_create', summary: '문자 손님이 내일 3시 예약을 원함',
  nameHint: null, whenText: null, date: null, time: null, durationMin: null, menuHint: null, target: null,
  refersTo: null, agreement: 'requested', ...input,
});
const result = (actions, threadState = actions.length === 0 ? 'none' : 'open') => ({ ruleVersion: 'sms-judge-1', threadState, actions });
const ok = (value, options) => {
  const parsed = parseJudgmentResult(value, options);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  return parsed.value;
};
const errors = (value, options) => {
  const parsed = parseJudgmentResult(value, options);
  assert.equal(parsed.ok, false);
  return parsed.errors;
};

describe('합성 예시 다섯 (B3 설계 노트)', () => {
  it('문자 "내일 3시에 예약할게요" → 예약 등록 하나, 이름·메뉴는 비어 있다', () => {
    const value = ok(result([action({ whenText: '내일 3시', date: '2026-12-10', time: '15:00' })]));
    assert.equal(value.actions[0].kind, 'booking_create');
    assert.equal(value.actions[0].nameHint, null);
    assert.equal(value.actions[0].menuHint, null);
  });

  it('통화 "토요일 오후에 시간 될까요?" → 시각이 없어 문의', () => {
    ok(result([action({ kind: 'inquiry', summary: '통화 손님이 토요일 오후 가능 여부를 물음', whenText: '토요일 오후', date: '2026-12-12' })]));
  });

  it('"토요일 2시 저랑, 일요일 4시 엄마 예약이요" → 항목 둘', () => {
    const value = ok(result([
      action({ key: 'a1', whenText: '토요일 2시', date: '2026-12-12', time: '14:00' }),
      action({ key: 'a2', whenText: '일요일 4시', date: '2026-12-13', time: '16:00', nameHint: '엄마' }),
    ]));
    assert.deepEqual(value.actions.map((a) => a.key), ['a1', 'a2']);
  });

  it('번호 없이 "김합성인데요, 내일 3시 돼요?" → 모델은 이름 힌트만 낸다(손님 찾기는 서버)', () => {
    ok(result([action({ kind: 'inquiry', nameHint: '김합성', whenText: '내일 3시', date: '2026-12-10', time: '15:00' })]));
  });

  it('"택배 도착했습니다" → 빈 배열(예약과 무관)', () => {
    assert.deepEqual(ok(result([])).actions, []);
  });
});

describe('변경·취소는 대상 단서를 갖는다 (12/09는 구조만)', () => {
  it('취소는 target 객체가 있어야 하고, 단서를 모르면 칸이 null이어도 된다', () => {
    ok(result([action({ kind: 'booking_cancel', target: { whenText: null, date: null, time: null } })]));
    ok(result([action({ kind: 'booking_change', whenText: '5시로', time: '17:00',
      target: { whenText: '내일 3시', date: '2026-12-10', time: '15:00' } })]));
    assert.deepEqual(errors(result([action({ kind: 'booking_cancel' })])), ['actions[0].target:required_for_change_or_cancel']);
  });

  it('등록·문의에는 target을 두지 않는다', () => {
    assert.deepEqual(errors(result([action({ target: { whenText: '내일', date: null, time: null } })])),
      ['actions[0].target:only_for_change_or_cancel']);
  });
});

describe('형식이 어긋나면 거절한다 — 판정 실패로 재시도(ST-M4-33)', () => {
  it('정해진 넷 밖의 종류, 처리 길 같은 모르는 칸, 전화번호 칸은 받지 않는다 (ST-M4-1·32, D-59)', () => {
    assert.deepEqual(errors(result([action({ kind: 'unrelated' })])), ['actions[0].kind:enum']);
    assert.deepEqual(errors(result([action({ route: 'auto_apply' })])), ['actions[0].?:unknown_field']);
    assert.deepEqual(errors(result([action({ phone: '010-0000-0000' })])), ['actions[0].?:unknown_field']);
    assert.deepEqual(errors({ ...result([]), confidence: 0.9 }), ['?:unknown_field']);
  });

  it('모르는 키 이름은 영문이든 한글이든 오류에 그대로 나오지 않는다 — 오류 목록은 로그에 남겨도 안전', () => {
    const leaked = errors(result([action({ SyntheticCustomer: 1, 김합성: 1 })]));
    assert.deepEqual(leaked, ['actions[0].?:unknown_field', 'actions[0].?:unknown_field']);
    const nested = errors(result([action({ kind: 'booking_change', target: { whenText: '내일', date: null, time: null, SyntheticCustomer: 1 } })]));
    assert.deepEqual(nested, ['actions[0].target.?:unknown_field']);
    for (const e of [...leaked, ...nested]) assert.doesNotMatch(e, /Synthetic|김합성/);
  });

  it('칸이 빠지면 거절한다 — 모르는 값은 빼지 말고 null로 낸다', () => {
    const { menuHint, ...missing } = action({});
    assert.equal(menuHint, null);
    assert.deepEqual(errors(result([missing])), ['actions[0].menuHint:required']);
  });

  it('날짜·시각·길이·키 형식', () => {
    assert.deepEqual(errors(result([action({ date: '2026-02-30' })])), ['actions[0].date:format']);
    assert.deepEqual(errors(result([action({ time: '24:00' })])), ['actions[0].time:format']);
    assert.deepEqual(errors(result([action({ durationMin: 0 })])), ['actions[0].durationMin:range']);
    assert.deepEqual(errors(result([action({ durationMin: 1.5 })])), ['actions[0].durationMin:range']);
    assert.deepEqual(errors(result([action({ key: 'a1' }), action({ key: 'a1' })])), ['actions[1].key:duplicate']);
    assert.deepEqual(errors(result([action({ summary: '  ' })])), ['actions[0].summary:empty']);
    assert.deepEqual(errors(result([action({ nameHint: '' })])), ['actions[0].nameHint:empty']);
    assert.deepEqual(errors({ ruleVersion: '규칙 1판', threadState: 'none', actions: [] }), ['ruleVersion:format']);
    assert.deepEqual(errors({ ruleVersion: 'sms-judge-1', threadState: 'none', actions: 'none' }), ['actions:type']);
    assert.deepEqual(errors('{"actions":[]}'), ['$:type']);
  });

  it('오류에는 칸 이름과 규칙 코드만 있고 손님 글은 없다 — 그대로 로그에 남겨도 된다 (ST-M12-18)', () => {
    const secret = '김합성 010-0000-0000 내일 3시';
    const found = errors(result([action({ kind: secret, date: secret, phone: secret })]));
    assert.ok(found.length > 0);
    for (const error of found) assert.ok(!error.includes('김합성') && !error.includes('010'), error);
  });
});

describe('맥락 칸 셋 — 어느 카드·예약인지, 합의 단계, 대화가 끝났는지 (설계 4-4절)', () => {
  const openItemKeys = ['c1', 'b1'];

  it('대기 카드 c1에 "그거 화요일 걸로 바꿀 수 있어요?" → 그 카드를 가리키는 등록 항목, 답을 기다림', () => {
    const value = ok(result([action({ whenText: '화요일', date: '2026-12-22', refersTo: 'c1' })]), { openItemKeys });
    assert.equal(value.actions[0].refersTo, 'c1');
    assert.equal(value.threadState, 'open');
  });

  it('예정 예약 b1을 취소하고 끝남 → 대상 b1, 합의, closed', () => {
    ok(result([action({ kind: 'booking_cancel', refersTo: 'b1', agreement: 'agreed',
      target: { whenText: '목요일 12시', date: '2026-12-24', time: '12:00' } })], 'closed'), { openItemKeys });
  });

  it('원장이 "토요일 2시 어떠세요?" 제안 → proposed, 손님이 거절 → declined', () => {
    ok(result([action({ agreement: 'proposed', whenText: '토요일 2시', date: '2026-12-19', time: '14:00' })]));
    ok(result([action({ agreement: 'declined', refersTo: 'c1' })], 'closed'), { openItemKeys });
  });

  it('"5분 늦어요"처럼 할 일이 없는 글은 빈 배열에 none 또는 closed', () => {
    ok(result([], 'none'));
    ok(result([], 'closed'));
  });

  it('요청에 없는 이름을 가리키면 지어낸 것으로 보고 거절한다 — 재시도', () => {
    assert.deepEqual(errors(result([action({ refersTo: 'c3' })]), { openItemKeys }), ['actions[0].refersTo:unknown_item']);
    assert.deepEqual(errors(result([action({ refersTo: 'c1' })]), { openItemKeys: [] }), ['actions[0].refersTo:unknown_item']);
  });

  it('이름은 c·b 뒤에 숫자만 — 실제 ID나 손님 글은 받지 않는다', () => {
    assert.deepEqual(errors(result([action({ refersTo: '3f2a9c10-0000-4000-8000-000000000000' })])), ['actions[0].refersTo:format']);
    assert.deepEqual(errors(result([action({ refersTo: '화요일 예약' })])), ['actions[0].refersTo:format']);
    assert.deepEqual(errors(result([action({ refersTo: 'c0' })])), ['actions[0].refersTo:format']);
    assert.deepEqual(errors(result([action({ refersTo: 1 })])), ['actions[0].refersTo:format']);
  });

  it('칸이 빠지거나 정해진 값 밖이면 거절한다', () => {
    const { refersTo, agreement, ...missing } = action({});
    assert.equal(refersTo, null);
    assert.equal(agreement, 'requested');
    assert.deepEqual(errors(result([missing])), ['actions[0].refersTo:required', 'actions[0].agreement:required']);
    assert.deepEqual(errors(result([action({ agreement: 'maybe' })])), ['actions[0].agreement:enum']);
    assert.deepEqual(errors({ ruleVersion: 'sms-judge-1', actions: [] }), ['threadState:enum']);
    assert.deepEqual(errors(result([], 'finished')), ['threadState:enum']);
  });

  it('할 일이 있는데 예약과 무관(none)이라고 하면 앞뒤가 안 맞아 거절한다', () => {
    assert.deepEqual(errors(result([action({})], 'none')), ['threadState:none_with_actions']);
  });
});

describe('모델 구조화 출력용 JSON 스키마', () => {
  it('검사기와 같은 칸·종류를 쓴다', () => {
    const item = JUDGMENT_RESULT_JSON_SCHEMA.properties.actions.items;
    assert.deepEqual(Object.keys(item.properties).sort(), Object.keys(action({})).sort());
    assert.deepEqual([...item.required].sort(), Object.keys(action({})).sort());
    assert.deepEqual(item.properties.kind.enum, [...JUDGMENT_KINDS]);
    assert.deepEqual(item.properties.agreement.enum, [...JUDGMENT_AGREEMENTS]);
    assert.deepEqual(JUDGMENT_RESULT_JSON_SCHEMA.properties.threadState.enum, [...THREAD_STATES]);
    assert.deepEqual([...JUDGMENT_RESULT_JSON_SCHEMA.required].sort(), ['actions', 'ruleVersion', 'threadState']);
    assert.equal(item.additionalProperties, false);
    assert.equal(JUDGMENT_RESULT_JSON_SCHEMA.additionalProperties, false);
  });
});
