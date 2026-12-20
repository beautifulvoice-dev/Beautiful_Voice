// A11 받아쓴 통화 글 다듬기 — 저장하기 전에 한 번(전사본은 처음 한 번만 채운다, 049).
// AC-AGT-22: 받아쓰기 모델이 생각 찌꺼기("thought …")를 글 앞에 붙여 내는 일이 있다. 그 덩어리를 뗀다.
// ASSUMPTION: 찌꺼기는 "thought"로 시작하는 첫 문단(빈 줄까지)이다. 빈 줄이 없으면 첫 줄만 뗀다.

const THOUGHT_PARAGRAPH = /^\s*thought\b[\s\S]*?\n[ \t]*\n/i;
const THOUGHT_LINE = /^\s*thought\b[^\n]*(?:\n|$)/i;

/** 다듬은 글. 남는 말이 없으면 null(말소리 없음과 같게 다룬다). */
export function cleanTranscript(text: string): string | null {
  const head = THOUGHT_PARAGRAPH.test(text) ? text.replace(THOUGHT_PARAGRAPH, '') : text.replace(THOUGHT_LINE, '');
  const out = head.trim();
  return out === '' ? null : out;
}
