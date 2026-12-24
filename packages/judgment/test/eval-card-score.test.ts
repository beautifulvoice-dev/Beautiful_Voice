// 카드 기준 채점(eval/card-score.ts) — 모델은 부르지 않는다. 합성 사례만.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { JudgmentAction, JudgmentResult } from '@bv/contracts/judgment';
import { caseRouteBase, expectedShapes, scoreCaseCards } from '../eval/card-score.ts';
import { scoreText } from '../eval/score.ts';
import type { TextSuite } from '../eval/text-cases.ts';

const suite = JSON.parse(readFileSync(new URL('../eval/texts.json', import.meta.url), 'utf8')) as TextSuite;
const byId = (id: string) => suite.cases.find((c) => c.id === id)!;
const action = (fields: Partial<JudgmentAction>): JudgmentAction => ({
  key: 'a1', kind: 'booking_create', summary: '요약', nameHint: null, whenText: null, date: null, time: null,
  durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', ...fields,
});
const result = (...actions: JudgmentAction[]): JudgmentResult => ({ ruleVersion: 't', threadState: 'open', actions });
const keys = (id: string) => Object.fromEntries([...(byId(id).openCards ?? []), ...(byId(id).appointments ?? [])].map((x) => [x.key, x.key]));
const score = (id: string, actual: JudgmentResult) => scoreCaseCards(suite, byId(id), actual, keys(id));

describe('카드 기준 채점', () => {
  it('세트의 모든 정답이 카드 계획으로 바뀐다', () => {
    for (const item of suite.cases) assert.doesNotThrow(() => expectedShapes(item.expect, caseRouteBase(suite, item)), item.id);
  });

  it('예정 예약이 없을 때 변경은 문의 카드라, 신규로 내면 카드도 오답이다(D-146)', () => {
    const got = { date: '2026-12-22', time: '11:30', agreement: 'agreed' as const };
    assert.deepEqual(score('C12', result(action({ ...got, kind: 'booking_change' }))), []);
    assert.deepEqual(scoreText(byId('C12').expect, result(action(got))), ['[0].kind']);
    assert.deepEqual(score('C12', result(action(got))), ['card:create_inquiry']);
  });

  it('대기 등록 카드를 가리키면 변경과 신규는 원본 칸은 달라도 같은 카드고, 시각이 다르면 카드도 오답이다', () => {
    const got = { kind: 'booking_change' as const, date: '2026-12-22', time: '14:00', refersTo: 'c1' };
    assert.deepEqual(scoreText(byId('X03').expect, result(action(got))), ['[0].kind']);
    assert.deepEqual(score('X03', result(action(got))), []);
    assert.deepEqual(score('X14', result(action({ date: '2026-12-22', time: '12:30' }))), ['card:create_registration']);
  });

  it('답변 보류(카드 없음)를 거절로 읽으면 카드에 거절 참조가 붙어 오답이다', () => {
    const declined = result(action({ date: '2026-12-23', time: '17:00', refersTo: 'c1', agreement: 'declined' }));
    assert.deepEqual(score('X21', declined), ['cards:count(0≠1)']);
    assert.deepEqual(score('X21', result(action({ date: '2026-12-23', time: '17:00', refersTo: 'c1', agreement: 'proposed' }))), []);
  });

  it('원장이 거절한 시각까지 따로 내면 등록 카드가 둘이라 오답이다', () => {
    const two = result(action({ key: 'a1', date: '2026-12-22', time: '19:00' }), action({ key: 'a2', date: '2026-12-22', time: '20:00', agreement: 'agreed' }));
    assert.deepEqual(score('N12', two), ['cards:count(1≠2)']);
  });

  it('서버가 말(whenText)을 다르게 읽어 시각 확인 카드가 되면, 모델 날짜·시각이 정답과 같아도 오답이다(#376 리뷰)', () => {
    const same = { date: '2026-12-22', time: '11:00' };
    assert.deepEqual(score('X14', result(action(same))), []);
    assert.notDeepEqual(score('X14', result(action({ ...same, whenText: '다음주 수요일 오전 11시' }))), []);
  });

  it('정답에 시각을 적지 않았으면 카드 시각은 보지 않는다', () => {
    assert.deepEqual(score('X03', result(action({ date: '2026-12-22', time: '14:00', refersTo: 'c1' }))), []);
  });

  it('대상을 refersTo로 안 짚어도 서버가 같은 예약을 찾으면 같은 취소 카드다', () => {
    const got = result(action({ kind: 'booking_cancel', target: { whenText: '토요일 2시', date: '2026-12-19', time: '14:00' } }));
    assert.deepEqual(scoreText(byId('Y01').expect, got), ['[0].refersTo']);
    assert.deepEqual(score('Y01', got), []);
  });
});
