// 통화 판정 채점 — 종류·날짜·시각(변경·취소는 대상 날짜·시각까지)이 모두 맞아야 정답이다.
// nameHint는 정답에 적힌 통화만 본다. 결과에는 틀린 칸 이름만 남기고 대본·답 글은 남기지 않는다.
import type { JudgmentAction, JudgmentResult } from '@bv/contracts/judgment';

export interface ExpectedAction {
  kind: JudgmentAction['kind'];
  date?: string | null;
  time?: string | null;
  nameHint?: string;
  target?: { date: string | null; time: string | null };
}

const order = (a: { date?: string | null; time?: string | null }) => `${a.date ?? ''} ${a.time ?? ''}`;

/** 틀린 칸 목록. 빈 배열이면 정답. */
export function scoreCall(expected: readonly ExpectedAction[], actual: readonly JudgmentAction[]): string[] {
  if (expected.length !== actual.length) return [`actions:count(${expected.length}≠${actual.length})`];
  const want = [...expected].sort((a, b) => order(a).localeCompare(order(b)));
  const got = [...actual].sort((a, b) => order(a).localeCompare(order(b)));
  const wrong: string[] = [];
  want.forEach((w, i) => {
    const g = got[i];
    if (g.kind !== w.kind) wrong.push(`[${i}].kind`);
    if (w.date !== undefined && g.date !== w.date) wrong.push(`[${i}].date`);
    if (w.time !== undefined && g.time !== w.time) wrong.push(`[${i}].time`);
    if (w.nameHint !== undefined && g.nameHint !== w.nameHint) wrong.push(`[${i}].nameHint`);
    if (w.target !== undefined && (g.target?.date !== w.target.date || g.target?.time !== w.target.time)) wrong.push(`[${i}].target`);
  });
  return wrong;
}

// ── 글 판정 채점(A4) — 정답에 적힌 칸만 본다. 맥락 칸(refersTo·agreement·threadState)도 같이 잰다(설계 9절). ──

export interface ExpectedTextAction {
  kind?: JudgmentAction['kind'];
  date?: string | null;
  time?: string | null;
  refersTo?: string | null;
  agreement?: JudgmentAction['agreement'];
  target?: { date?: string | null; time?: string | null };
}

export interface ExpectedText {
  threadState?: JudgmentResult['threadState'];
  actions: ExpectedTextAction[];
}

/** 틀린 칸 목록. 빈 배열이면 정답. 항목은 날짜·시각 순으로 맞춰 본다. */
export function scoreText(expected: ExpectedText, actual: JudgmentResult): string[] {
  const wrong: string[] = [];
  if (expected.threadState !== undefined && actual.threadState !== expected.threadState) wrong.push('threadState');
  if (expected.actions.length !== actual.actions.length) return [...wrong, `actions:count(${expected.actions.length}≠${actual.actions.length})`];
  const want = [...expected.actions].sort((a, b) => order(a).localeCompare(order(b)));
  const got = [...actual.actions].sort((a, b) => order(a).localeCompare(order(b)));
  want.forEach((w, i) => {
    const g = got[i];
    for (const field of ['kind', 'date', 'time', 'refersTo', 'agreement'] as const) {
      if (w[field] !== undefined && g[field] !== w[field]) wrong.push(`[${i}].${field}`);
    }
    if (w.target !== undefined) {
      if (g.target === null) wrong.push(`[${i}].target`);
      else if ((w.target.date !== undefined && g.target.date !== w.target.date) || (w.target.time !== undefined && g.target.time !== w.target.time)) wrong.push(`[${i}].target`);
    }
  });
  return wrong;
}
