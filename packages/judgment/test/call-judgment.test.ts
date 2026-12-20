import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JUDGMENT_RESULT_JSON_SCHEMA } from '@bv/contracts/judgment';
import { CALL_RULE_VERSION, buildCallJudgmentRequest, localAnchor, readJudgmentAnswer } from '../src/call-judgment.ts';

const transcript = ['원장: 네 합성 뷰티입니다.', '손님: 김합성인데요, 내일 2시 윤곽 돼요?', '원장: 네 가능해요.'];

describe('판정 요청 조립 (S10-2)', () => {
  it('통화 시작 시각을 매장 현지 날짜·요일·시각으로 준다', () => {
    assert.equal(localAnchor(new Date('2026-12-09T05:20:00Z'), 'Asia/Seoul'), '2026-12-09(수) 14:20');
  });

  it('UTC로는 전날 밤이어도 서울 자정이 지났으면 서울 날짜가 오늘이다', () => {
    assert.equal(localAnchor(new Date('2026-12-08T15:05:00Z'), 'Asia/Seoul'), '2026-12-09(수) 00:05');
  });

  it('요청에는 기준 시각, 판, 대본이 들어가고 B3 스키마를 그대로 쓴다', () => {
    const request = buildCallJudgmentRequest({ startedAt: new Date('2026-12-09T05:20:00Z'), timeZone: 'Asia/Seoul', transcript });
    assert.equal(request.ruleVersion, CALL_RULE_VERSION);
    assert.equal(request.jsonSchema, JUDGMENT_RESULT_JSON_SCHEMA);
    assert.match(request.user, /^통화 시작: 2026-12-09\(수\) 14:20 \(Asia\/Seoul\)\nruleVersion: call-/);
    assert.ok(request.user.endsWith(transcript.join('\n')));
  });

  it('대본 안에서 말한 번호도 [연락처]로 가려서 보낸다(설계 8절)', () => {
    const request = buildCallJudgmentRequest({ startedAt: new Date('2026-12-09T05:20:00Z'), timeZone: 'Asia/Seoul',
      transcript: ['손님: 제 번호는 010-0000-0000이에요.', '원장: 네 내일 2시요.'] });
    assert.doesNotMatch(request.user, /010-0000-0000/);
    assert.match(request.user, /손님: 제 번호는 \[연락처\]이에요\.\n원장: 네 내일 2시요\./);
  });

  it('발신 번호·매장 ID·고객 ID를 받을 칸이 없어 모델로 가지 않는다 (ST-M4-10)', () => {
    const input = {
      startedAt: new Date('2026-12-09T05:20:00Z'), timeZone: 'Asia/Seoul', transcript,
      callerPhone: '010-0000-0000', shopId: 'shop-synthetic', customerId: 'customer-synthetic',
    };
    const request = buildCallJudgmentRequest(input);
    const sent = request.system + request.user;
    for (const leaked of ['010-0000-0000', 'shop-synthetic', 'customer-synthetic']) assert.ok(!sent.includes(leaked));
  });

  it('빈 대본과 잘못된 시각은 요청을 만들지 않는다', () => {
    assert.throws(() => buildCallJudgmentRequest({ startedAt: new Date('2026-12-09T05:20:00Z'), timeZone: 'Asia/Seoul', transcript: [' '] }), RangeError);
    assert.throws(() => localAnchor(new Date('x'), 'Asia/Seoul'), RangeError);
  });
});

describe('모델 답 읽기 — 실패는 판정 실패로 재시도 (M3-R5)', () => {
  const action = {
    key: 'a1', kind: 'booking_create', summary: '통화로 내일 14:00 윤곽 예약', nameHint: '김합성',
    whenText: '내일 2시', date: '2026-12-10', time: '14:00', durationMin: null, menuHint: '윤곽', target: null,
    refersTo: null, agreement: 'agreed',
  };
  const answer = (value: unknown) => JSON.stringify(value);

  it('B3 형식이면 그대로 받는다. 코드 울타리(```json)도 벗긴다', () => {
    const result = readJudgmentAnswer('```json\n' + answer({ ruleVersion: CALL_RULE_VERSION, threadState: 'closed', actions: [action] }) + '\n```');
    assert.ok(result.ok);
    assert.equal(result.value.actions[0].date, '2026-12-10');
  });

  it('무관은 빈 배열로 받는다 (M10-R7)', () => {
    assert.deepEqual(readJudgmentAnswer(answer({ ruleVersion: CALL_RULE_VERSION, threadState: 'none', actions: [] })),
      { ok: true, value: { ruleVersion: CALL_RULE_VERSION, threadState: 'none', actions: [] } });
  });

  it('JSON이 아니면 $:json, 판이 다르면 ruleVersion:mismatch — 오류에 손님 글이 없다', () => {
    assert.deepEqual(readJudgmentAnswer('김합성 손님 내일 2시 예약이에요'), { ok: false, errors: ['$:json'] });
    assert.deepEqual(readJudgmentAnswer(answer({ ruleVersion: 'call-old', threadState: 'closed', actions: [action] })), { ok: false, errors: ['ruleVersion:mismatch'] });
  });

  it('형식 위반은 B3 검사기 오류를 그대로 돌려준다', () => {
    const result = readJudgmentAnswer(answer({ ruleVersion: CALL_RULE_VERSION, threadState: 'closed', actions: [{ ...action, time: '오후 2시', phone: '010-0000-0000' }] }));
    assert.deepEqual(result, { ok: false, errors: ['actions[0].?:unknown_field', 'actions[0].time:format'] });
  });

  it('통화에는 카드·예약 목록을 붙이지 않아서, 모델이 refersTo를 채우면 지어낸 것으로 보고 다시 묻는다', () => {
    const result = readJudgmentAnswer(answer({ ruleVersion: CALL_RULE_VERSION, threadState: 'closed', actions: [{ ...action, refersTo: 'c1' }] }));
    assert.deepEqual(result, { ok: false, errors: ['actions[0].refersTo:unknown_item'] });
  });

  it('지시문이 새 칸 셋(합의·대화 상태·refersTo)을 설명한다', () => {
    const { system } = buildCallJudgmentRequest({ startedAt: new Date('2026-12-09T05:20:00Z'), timeZone: 'Asia/Seoul', transcript });
    for (const word of ['agreement', 'threadState', 'refersTo', 'requested', 'proposed', 'agreed', 'declined', 'open', 'closed', 'none']) {
      assert.ok(system.includes(word), word);
    }
  });
});

describe('채점 기준 (eval/score.ts)', () => {
  const base = { key: 'a1', summary: '요약', nameHint: null, whenText: null, durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'agreed' } as const;
  it('순서와 상관없이 종류·날짜·시각이 맞으면 정답, 다르면 틀린 칸만 남는다', async () => {
    const { scoreCall } = await import('../eval/score.ts');
    const a = { ...base, kind: 'booking_create', date: '2026-12-11', time: '15:00' } as const;
    const b = { ...base, key: 'a2', kind: 'booking_create', date: '2026-12-11', time: '16:00' } as const;
    const want = [{ kind: 'booking_create', date: '2026-12-11', time: '15:00' }, { kind: 'booking_create', date: '2026-12-11', time: '16:00' }] as const;
    assert.deepEqual(scoreCall(want, [b, a]), []);
    assert.deepEqual(scoreCall(want, [a, { ...b, time: '16:30' }]), ['[1].time']);
    assert.deepEqual(scoreCall([], [a]), ['actions:count(0≠1)']);
    assert.deepEqual(scoreCall([{ kind: 'inquiry' }], [{ ...a, kind: 'inquiry', date: null, time: null }]), []);
  });
});
