// 글 평가 세트(eval/texts.json) 자체 검사와 채점 기준. 모델은 부르지 않는다.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JUDGMENT_AGREEMENTS, JUDGMENT_KINDS, THREAD_STATES, type JudgmentAction, type JudgmentResult } from '@bv/contracts/judgment';
import { scoreText, type ExpectedText } from '../eval/score.ts';

interface Item { key: string; startAt: string | null }
interface Case {
  id: string; tag: string; channel: string; from?: string; text: string; knownCustomer: boolean;
  thread?: { at: string; channel: string; from: string; text?: string; summary?: string }[];
  openCards?: Item[]; appointments?: Item[]; expect: ExpectedText;
}
const suite = JSON.parse(readFileSync(new URL('../eval/texts.json', import.meta.url), 'utf8')) as {
  now: string; cases: Case[]; pendingDecision: { id: string; tag: string; text: string }[];
};
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

describe('글 평가 세트 첫판', () => {
  it('44건, id가 겹치지 않는다', () => {
    assert.equal(suite.cases.length, 44);
    assert.equal(new Set(suite.cases.map((c) => c.id)).size, suite.cases.length);
  });

  it('답변 보류(M10-03)는 문자·통화 받아쓰기 모두 거절이 아니라 proposed로 채점한다', () => {
    const deferrals = suite.cases.filter((c) => c.tag.includes('M10-03') && c.openCards?.length);
    assert.deepEqual([...new Set(deferrals.map((c) => c.channel))].sort(), ['call', 'sms']);
    for (const c of deferrals) assert.deepEqual(c.expect.actions.map((a) => [a.refersTo, a.agreement]), [['c1', 'proposed']], c.id);
    // 대기 카드가 없는 보류(A12·HA3)도 거절이 아니라 proposed다.
    for (const c of suite.cases.filter((x) => x.tag.includes('M10-03') && !x.openCards?.length)) assert.equal(c.expect.actions[0]?.agreement, 'proposed', c.id);
  });

  it('PM 결정 대기 사례는 채점 목록(cases)에 넣지 않는다', () => {
    const ids = new Set(suite.cases.map((c) => c.id));
    for (const p of suite.pendingDecision) assert.ok(!ids.has(p.id), p.id);
  });

  it('묻는 말은 날짜·구체적 시각이 다 있으면 등록, 시각이 없으면 문의로 채점한다(D-181)', () => {
    const kind = (id: string) => suite.cases.find((c) => c.id === id)?.expect.actions.map((a) => a.kind);
    assert.deepEqual([kind('P01'), kind('P02')], [['booking_create'], ['booking_create']]);
    assert.deepEqual([kind('P03'), kind('X02')], [['inquiry'], ['inquiry']]);
  });

  it('정답의 refersTo는 그 사례에 있는 카드·예약 이름이고, 값은 계약 안에 있다', () => {
    for (const c of suite.cases) {
      const keys = [...(c.openCards ?? []), ...(c.appointments ?? [])].map((item) => item.key);
      assert.deepEqual(keys, [...(c.openCards ?? []).map((_, i) => `c${i + 1}`), ...(c.appointments ?? []).map((_, i) => `b${i + 1}`)], c.id);
      if (c.expect.threadState !== undefined) assert.ok(THREAD_STATES.includes(c.expect.threadState), c.id);
      for (const a of c.expect.actions) {
        if (a.refersTo) assert.ok(keys.includes(a.refersTo), `${c.id} ${a.refersTo}`);
        if (a.kind) assert.ok(JUDGMENT_KINDS.includes(a.kind), c.id);
        if (a.agreement) assert.ok(JUDGMENT_AGREEMENTS.includes(a.agreement), c.id);
      }
    }
  });

  it('시각은 매장 현지 표기이고 앞 연락은 지금보다 앞이다', () => {
    for (const c of suite.cases) {
      const now = ((c as { now?: string }).now ?? suite.now).slice(0, 16);
      for (const t of c.thread ?? []) {
        assert.match(t.at, LOCAL, c.id);
        assert.ok(t.at < now, c.id);
        assert.ok(t.text !== undefined || t.summary !== undefined, c.id);
      }
      for (const item of [...(c.openCards ?? []), ...(c.appointments ?? [])]) if (item.startAt !== null) assert.match(item.startAt, LOCAL, c.id);
    }
  });

  it('실제 번호처럼 보이는 글이 없다(합성 자료만)', () => {
    assert.doesNotMatch(readFileSync(new URL('../eval/texts.json', import.meta.url), 'utf8'), /01[016789][\s-]?\d{3,4}[\s-]?\d{4}/);
  });
});

describe('평가 세트 종류 고르게', () => {
  it('변경·취소·문의·할 일 없음이 각각 3건 이상, 통화 받아쓰기도 있다', () => {
    const count = (kind: string) => suite.cases.filter((c) => c.expect.actions.some((a) => a.kind === kind)).length;
    for (const kind of ['booking_change', 'booking_cancel', 'inquiry']) assert.ok(count(kind) >= 3, kind);
    assert.ok(suite.cases.filter((c) => c.expect.actions.length === 0).length >= 3);
    assert.ok(suite.cases.filter((c) => c.channel === 'call').length >= 10);
  });
});

describe('글 채점 기준', () => {
  const action = (fields: Partial<JudgmentAction>): JudgmentAction => ({
    key: 'a1', kind: 'booking_create', summary: '요약', nameHint: null, whenText: null, date: null, time: null,
    durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', ...fields,
  });
  const result = (actions: JudgmentAction[], threadState: JudgmentResult['threadState'] = 'open'): JudgmentResult => ({ ruleVersion: 't', threadState, actions });

  it('정답에 적힌 칸만 본다', () => {
    const got = result([action({ date: '2026-12-22', refersTo: 'c1', summary: '아무 요약' })]);
    assert.deepEqual(scoreText({ actions: [{ kind: 'booking_create', date: '2026-12-22', refersTo: 'c1' }] }, got), []);
    assert.deepEqual(scoreText({ threadState: 'closed', actions: [{ refersTo: 'c2', agreement: 'agreed' }] }, got),
      ['threadState', '[0].refersTo', '[0].agreement']);
  });

  it('refersTo: null도 정답으로 적으면 채점한다', () => {
    assert.deepEqual(scoreText({ actions: [{ refersTo: null }] }, result([action({ refersTo: 'c1' })])), ['[0].refersTo']);
  });

  it('항목 수가 다르면 그것만 남기고, 순서는 날짜·시각으로 맞춘다', () => {
    const two = result([action({ key: 'a2', date: '2026-12-20', time: '16:00' }), action({ date: '2026-12-19', time: '14:00' })]);
    assert.deepEqual(scoreText({ actions: [{ date: '2026-12-19', time: '14:00' }, { date: '2026-12-20', time: '16:00' }] }, two), []);
    assert.deepEqual(scoreText({ actions: [] }, two), ['actions:count(0≠2)']);
  });

  it('변경·취소 대상은 적힌 칸만 본다', () => {
    const cancel = result([action({ kind: 'booking_cancel', target: { whenText: '목요일', date: '2026-12-24', time: null } })]);
    assert.deepEqual(scoreText({ actions: [{ target: { date: '2026-12-24' } }] }, cancel), []);
    assert.deepEqual(scoreText({ actions: [{ target: { date: '2026-12-23' } }] }, cancel), ['[0].target']);
  });
});
