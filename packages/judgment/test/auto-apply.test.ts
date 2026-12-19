import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideAutoApply, type AutoApplyInput } from '../src/auto-apply.ts';
import type { CardOp } from '../src/routing.ts';

// 합성. 기준 시각 2026-12-18 10:00 서울.
const NOW = new Date('2026-12-18T01:00:00Z');
const reg = (fields: Partial<Extract<CardOp, { op: 'create_registration' }>> = {}): CardOp => ({
  op: 'create_registration', actionKey: 'a1', summary: '통화로 내일 3시', nameHint: null, durationMin: null, changeRequest: false,
  startAt: new Date('2026-12-19T06:00:00Z'), timeCheck: null, menuId: 'm1', menuText: null, menuCheck: false, ...fields,
});
const input = (fields: Partial<AutoApplyInput> = {}): AutoApplyInput => ({
  switchOn: true, channel: 'call', ops: [reg()], agreement: 'agreed', phoneCustomers: 1, now: NOW,
  // 5분 전에 끝난 2분 통화, 앱 시각과 서버가 받은 시각이 같음.
  callEndedAt: new Date(NOW.getTime() - 5 * 60_000), occurredAt: new Date(NOW.getTime() - 7 * 60_000),
  receivedAt: new Date(NOW.getTime() - 7 * 60_000), transcriptConfidence: 0.95, ...fields,
});
const blockers = (fields: Partial<AutoApplyInput>) => {
  const decision = decideAutoApply(input(fields));
  return decision.ok ? [] : decision.blockers;
};

describe('통화 합의 바로 반영 조건 (#297 4절)', () => {
  it('통화·확정·새 예약 하나·확인 표시 없음·앞날·번호로 고객 한 명 → 바로 반영', () => {
    const decision = decideAutoApply(input());
    assert.equal(decision.ok, true);
    assert.equal(decision.ok && decision.registration.actionKey, 'a1');
  });
  it('앞선 문의 카드 대체는 함께 와도 된다', () => {
    assert.equal(decideAutoApply(input({ ops: [reg(), { op: 'supersede_inquiry', cardId: 'c1' }] })).ok, true);
  });
  it('하나라도 못 채우면 카드(이유를 모두 남김)', () => {
    assert.deepEqual(blockers({ switchOn: false }), ['switch_off']);
    assert.deepEqual(blockers({ channel: 'sms' }), ['not_call']);
    assert.deepEqual(blockers({ agreement: 'requested' }), ['not_agreed']);
    assert.deepEqual(blockers({ phoneCustomers: 0 }), ['customer_not_matched']);
    assert.deepEqual(blockers({ phoneCustomers: 2 }), ['customer_not_matched']);
    assert.deepEqual(blockers({ ops: [reg({ changeRequest: true })] }), ['change_request']);
    assert.deepEqual(blockers({ ops: [reg({ startAt: null, timeCheck: { ruleStartAt: null, modelStartAt: null } })] }), ['time_check']);
    assert.deepEqual(blockers({ ops: [reg({ startAt: null })] }), ['no_start']);
    assert.deepEqual(blockers({ ops: [reg({ startAt: new Date('2026-12-18T00:30:00Z') })] }), ['not_future']);
    assert.deepEqual(blockers({ ops: [reg({ menuCheck: true })] }), ['menu_check']);
    assert.deepEqual(blockers({ ops: [reg({ menuId: null, menuText: '이름 모를 관리' })] }), ['menu_check']);
  });
  it('지연·시계 어긋남이면 카드(ADR-0002 개정, #327 리뷰) — 15분·2분 경계는 바로 반영', () => {
    const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
    assert.deepEqual(blockers({ callEndedAt: ago(16) }), ['delayed'], '통화 끝나고 16분 뒤 판정');
    assert.equal(decideAutoApply(input({ callEndedAt: ago(15) })).ok, true, '딱 15분은 된다');
    assert.deepEqual(blockers({ occurredAt: ago(4), receivedAt: ago(7) }), ['clock_skew'], '앱 시각이 받은 시각보다 3분 뒤');
    assert.equal(decideAutoApply(input({ occurredAt: ago(5), receivedAt: ago(7) })).ok, true, '딱 2분은 된다');
  });
  it('받아쓰기 신뢰도가 없거나 기준 미만이면 카드(ADR-0002, #327 리뷰) — 기준값은 바로 반영', () => {
    assert.deepEqual(blockers({ transcriptConfidence: null }), [], '공급자가 신뢰도를 주지 않으면 구조 조건만 본다(#187 C)');
    assert.deepEqual(blockers({ transcriptConfidence: 0.89 }), ['low_confidence']);
    assert.deepEqual(blockers({ transcriptConfidence: Number.NaN }), ['low_confidence']);
    assert.deepEqual(blockers({ transcriptConfidence: 0.9 }), []);
  });
  it('메뉴를 말하지 않은 통화(메뉴 없음)는 막지 않는다', () => {
    assert.equal(decideAutoApply(input({ ops: [reg({ menuId: null, menuText: null })] })).ok, true);
  });
  it('예약이 둘이거나 다른 일이 섞이면 카드', () => {
    assert.deepEqual(blockers({ ops: [reg(), reg({ actionKey: 'a2' })] }), ['not_single_booking']);
    assert.deepEqual(blockers({ ops: [reg(), { op: 'add_reference', cardId: 'c1', note: 'same' }] }), ['not_single_booking']);
    assert.deepEqual(blockers({ ops: [] }), ['not_single_booking']);
  });
});
