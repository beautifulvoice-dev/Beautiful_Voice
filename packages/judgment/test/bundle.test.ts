import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { joinBubbles, readyKakaoBundles, splitKakaoBundles } from '../src/bundle.ts';

// 합성 말풍선. 시각은 기준 시각부터 몇 초 뒤인지.
const T0 = Date.parse('2026-12-17T11:00:00Z');
const b = (id: string, sec: number) => ({ id, occurredAt: new Date(T0 + sec * 1000) });
const at = (sec: number) => new Date(T0 + sec * 1000);

describe('카카오 묶음', () => {
  it('K-01: 20초 동안 말풍선 넷 → 한 묶음, 마지막 뒤 30초(50초)에 닫힘', () => {
    const bundles = splitKakaoBundles([b('k3', 14), b('k1', 0), b('k4', 20), b('k2', 5)]);
    assert.deepEqual(bundles, [{ leadId: 'k1', memberIds: ['k1', 'k2', 'k3', 'k4'], closesAt: at(50) }]);
  });

  it('아직 30초가 안 지났으면 기다리고, 지나면 판정할 묶음이 된다', () => {
    const bubbles = [b('k1', 0), b('k2', 20)];
    assert.deepEqual(readyKakaoBundles(bubbles, at(49)), []);
    assert.equal(readyKakaoBundles(bubbles, at(50)).length, 1);
  });

  it('계속 이어 보내도 첫 수신부터 60초에 닫고, 그 뒤 말풍선은 새 묶음', () => {
    const bundles = splitKakaoBundles([b('k1', 0), b('k2', 25), b('k3', 50), b('k4', 70)]);
    assert.deepEqual(bundles.map((x) => [x.leadId, x.memberIds, x.closesAt.getTime()]), [
      ['k1', ['k1', 'k2', 'k3'], at(60).getTime()],
      ['k4', ['k4'], at(100).getTime()],
    ]);
    assert.deepEqual(readyKakaoBundles([b('k1', 0), b('k2', 25), b('k3', 50), b('k4', 70)], at(60)).map((x) => x.leadId), ['k1']);
  });

  it('30초 넘게 쉬었다 보낸 말풍선은 앞 묶음에 넣지 않는다(딱 30초면 이미 닫힘)', () => {
    assert.deepEqual(splitKakaoBundles([b('k1', 0), b('k2', 30)]).map((x) => x.memberIds), [['k1'], ['k2']]);
  });

  it('글은 받은 순서대로 줄바꿈으로 잇는다', () => {
    assert.equal(joinBubbles(['안녕하세요', '혹시', '이번 주 금요일 4시']), '안녕하세요\n혹시\n이번 주 금요일 4시');
  });
});
