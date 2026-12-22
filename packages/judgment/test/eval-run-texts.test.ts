import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { buildTextJudgmentRequest } from '../src/text-judgment.ts';
import { byGroup, caseBundle, caseGroup, summarize, type TextSuite } from '../eval/text-cases.ts';

// 평가 실행기의 모델 밖 부분 — 사례 → 맥락, 요약 계산. 합성 사례만.
const suite = JSON.parse(readFileSync(new URL('../eval/texts.json', import.meta.url), 'utf8')) as TextSuite;

describe('글 판정 평가 실행기', () => {
  it('모든 사례가 작업자와 같은 요청으로 만들어진다(맥락 있이·없이)', () => {
    for (const item of suite.cases) {
      for (const withContext of [true, false]) {
        const request = buildTextJudgmentRequest(caseBundle(suite, item, withContext));
        assert.ok(request.user.length > 0, item.id);
      }
    }
  });
  it('대기 카드·예정 예약은 사례 key(c1·b1) 그대로 모델에 보인다, 맥락 없이면 빠진다', () => {
    const item = suite.cases.find((c) => c.openCards?.length && c.appointments === undefined)!;
    assert.match(buildTextJudgmentRequest(caseBundle(suite, item)).user, /c1/);
    assert.doesNotMatch(buildTextJudgmentRequest(caseBundle(suite, item, false)).user, /c1:/);
  });
  it('통화 뒤 이어지는 문자는 앞 통화의 요약과 함께 모델에 전달된다', () => {
    const item = suite.cases.find((c) => c.id === 'X13')!;
    const request = buildTextJudgmentRequest(caseBundle(suite, item));
    assert.match(request.user, /통화 요약:.*2시 15분/);
    const withoutContext = buildTextJudgmentRequest(caseBundle(suite, item, false));
    assert.doesNotMatch(withoutContext.user, /2시 15분/);
  });
  it('사례 시각은 매장 현지(+09:00)로 읽는다', () => {
    const item = suite.cases.find((c) => c.thread?.length)!;
    assert.equal(caseBundle(suite, item).thread[0]!.occurredAt.toISOString(), new Date(`${item.thread![0]!.at}:00+09:00`).toISOString());
  });
  it('요약: 정답·refersTo·형식 오류·흔들림·p95', () => {
    const mini: TextSuite = { ...suite, cases: suite.cases.slice(0, 2) };
    const [a, b] = mini.cases.map((c) => c.id);
    const s = summarize(mini, [
      [{ id: a!, wrong: [], refersToWrong: false, ms: 100 }, { id: b!, wrong: ['[0].time'], refersToWrong: null, ms: 300 }],
      [{ id: a!, wrong: [], refersToWrong: false, ms: 200 }, { id: b!, wrong: null, refersToWrong: null, ms: 400 }],
    ]);
    assert.deepEqual(s, { cases: 4, correct: 2, refersToRight: 2, refersToTotal: 2, formatErrors: 1, flips: 1, p95Ms: 400, infraErrors: 0, answered: 4, cardCorrect: 0,
      fixedByFormatRetry: 0, formatRetryInfra: 0, tokens: { input: 0, output: 0, reasoning: 0, calls: 0 } });
  });
  it('요약: 공급자 실패는 형식 오류·흔들림·p95에서 빼고 따로 센다, 카드 정답도 센다', () => {
    const mini: TextSuite = { ...suite, cases: suite.cases.slice(0, 1) };
    const a = mini.cases[0]!.id;
    const s = summarize(mini, [
      [{ id: a, wrong: [], refersToWrong: null, ms: 100, cardWrong: [] }],
      [{ id: a, wrong: null, refersToWrong: null, ms: 50_000, infra: true, cardWrong: null }],
      [{ id: a, wrong: ['[0].kind'], refersToWrong: null, ms: 200, cardWrong: [] }],
    ]);
    assert.deepEqual(s, { cases: 3, correct: 1, refersToRight: 0, refersToTotal: 0, formatErrors: 0, flips: 1, p95Ms: 200, infraErrors: 1, answered: 2, cardCorrect: 2,
      fixedByFormatRetry: 0, formatRetryInfra: 0, tokens: { input: 0, output: 0, reasoning: 0, calls: 0 } });
  });
  it('요약: 다시 묻기가 공급자 실패여도 첫 답의 형식 오류로 센다(#382 리뷰)', () => {
    const mini: TextSuite = { ...suite, cases: suite.cases.slice(0, 1) };
    const s = summarize(mini, [[{ id: mini.cases[0]!.id, wrong: null, refersToWrong: null, ms: 100, retryInfra: true }]]);
    assert.deepEqual([s.formatErrors, s.answered, s.infraErrors, s.formatRetryInfra], [1, 1, 0, 1]);
  });
  it('요약: 형식 오류 뒤 다시 물어 정답이 된 회차와 토큰 합을 센다', () => {
    const mini: TextSuite = { ...suite, cases: suite.cases.slice(0, 1) };
    const a = mini.cases[0]!.id;
    const s = summarize(mini, [
      [{ id: a, wrong: null, refersToWrong: null, ms: 100, retryWrong: [], usage: { input: 1000, output: 300, reasoning: 200 } }],
      [{ id: a, wrong: null, refersToWrong: null, ms: 100, retryWrong: null, usage: { input: 1000, output: 100, reasoning: 0 } }],
      [{ id: a, wrong: [], refersToWrong: null, ms: 100 }],
    ]);
    assert.equal(s.formatErrors, 2);
    assert.equal(s.fixedByFormatRetry, 1);
    assert.deepEqual(s.tokens, { input: 2000, output: 400, reasoning: 200, calls: 2 });
  });
  it('종류별 표: 정답 첫 항목 종류와 통화/글로 묶는다', () => {
    const call = suite.cases.find((c) => c.channel === 'call' && c.expect.actions[0]?.kind === 'booking_create')!;
    const none = suite.cases.find((c) => c.expect.actions.length === 0)!;
    assert.equal(caseGroup(call), '등록·통화');
    assert.match(caseGroup(none), /^할 일 없음·글$/);
    const mini: TextSuite = { ...suite, cases: [call, none] };
    assert.deepEqual(byGroup(mini, [
      [{ id: call.id, wrong: [], refersToWrong: null, ms: 1 }, { id: none.id, wrong: ['actions:count(0≠1)'], refersToWrong: null, ms: 1 }],
      [{ id: call.id, wrong: null, refersToWrong: null, ms: 1 }, { id: none.id, wrong: [], refersToWrong: null, ms: 1 }],
    ]), [{ group: '등록·통화', runs: 2, correct: 1 }, { group: '할 일 없음·글', runs: 2, correct: 1 }]);
  });
});
