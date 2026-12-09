// 통화 판정 채점 — 종류·날짜·시각(변경·취소는 대상 날짜·시각까지)이 모두 맞아야 정답이다.
// nameHint는 정답에 적힌 통화만 본다. 결과에는 틀린 칸 이름만 남기고 대본·답 글은 남기지 않는다.
import type { JudgmentAction } from '@bv/contracts/judgment';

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
