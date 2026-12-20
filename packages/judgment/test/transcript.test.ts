import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanTranscript } from '../src/transcript.ts';

// 합성 대본.
describe('받아쓴 통화 글 다듬기 (AC-AGT-22)', () => {
  it('"thought"로 시작하는 첫 문단을 뗀다', () => {
    assert.equal(cleanTranscript('thought The user wants a transcript.\nLet me listen.\n\n손님: 내일 3시 돼요?\n원장: 네 돼요.'),
      '손님: 내일 3시 돼요?\n원장: 네 돼요.');
  });
  it('빈 줄이 없으면 첫 줄만 뗀다', () => {
    assert.equal(cleanTranscript('Thought: transcribing\n손님: 예약하려고요'), '손님: 예약하려고요');
  });
  it('찌꺼기가 없으면 앞뒤 빈칸만 정리한다', () => {
    assert.equal(cleanTranscript('  손님: thought가 아니라 생각이요  '), '손님: thought가 아니라 생각이요');
  });
  it('남는 말이 없으면 null', () => {
    assert.equal(cleanTranscript('thought nothing here'), null);
    assert.equal(cleanTranscript('   '), null);
  });
});
