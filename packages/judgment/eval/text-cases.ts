// 글 판정 평가 세트(texts.json) 한 건 → 작업자가 모델에 보내는 것과 같은 맥락(ContextBundle). 모델을 부르지 않는 순수 함수.
// 맥락 없이(withContext=false)는 앞 연락·대기 카드·예정 예약을 비운다 — 맥락 컨트롤 효과를 숫자로 보려고(설계 9절).
import type { ContactChannel, ContextBundle, OpenCardKind } from '../src/context.ts';
import type { ExpectedText } from './score.ts';

export interface TextCase {
  id: string;
  tag: string;
  /** 이 사례의 '지금'. 없으면 세트의 now(실제 로그 사례는 받은 시각마다 다르다). */
  now?: string;
  knownCustomer: boolean;
  channel: ContactChannel;
  from?: 'customer' | 'owner';
  text: string;
  thread?: { at: string; channel: ContactChannel; from: 'customer' | 'owner' | 'system'; text?: string; summary?: string }[];
  openCards?: { key: string; kind: OpenCardKind; startAt: string | null; menuName: string | null }[];
  appointments?: { key: string; startAt: string; menuName: string | null }[];
  expect: ExpectedText;
}

export interface TextSuite { now: string; timeZone: string; closedDates: string[]; menuNames: string[]; cases: TextCase[] }

/** 사례의 시각은 매장 현지 표기(오프셋 없음 → +09:00). */
const local = (at: string) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(at) ? at : `${at.length === 16 ? `${at}:00` : at}+09:00`);

export function caseBundle(suite: TextSuite, item: TextCase, withContext = true): ContextBundle {
  const now = new Date(item.now ?? suite.now);
  return {
    timeZone: suite.timeZone,
    current: { id: `${item.id}-now`, occurredAt: now, channel: item.channel, from: item.from ?? 'customer', text: item.text },
    thread: !withContext ? [] : (item.thread ?? []).map((t, i) => ({
      id: `${item.id}-t${i}`, occurredAt: local(t.at), channel: t.channel, from: t.from, text: t.channel === 'call' ? null : t.text ?? null, summary: t.summary ?? null,
    })),
    // 대기 카드·예정 예약의 id를 사례 key(c1·b1)로 둔다 — 직렬화가 같은 순서로 c1·b1 이름을 붙이므로 답의 refersTo를 그대로 견준다.
    openCards: !withContext ? [] : (item.openCards ?? []).map((c) => ({
      id: c.key, kind: c.kind, startAt: c.startAt === null ? null : local(c.startAt), menuName: c.menuName, checks: [],
    })),
    appointments: !withContext ? [] : (item.appointments ?? []).map((a) => ({ id: a.key, startAt: local(a.startAt), menuName: a.menuName })),
    menuNames: suite.menuNames,
    closedDates: suite.closedDates,
    knownCustomer: item.knownCustomer,
  };
}

/** 여러 번 돌린 결과 요약. 손님 글·모델 답 글은 넣지 않는다(정오답·칸 이름만). */
export interface RunSummary { cases: number; correct: number; refersToRight: number; refersToTotal: number; formatErrors: number; flips: number; p95Ms: number | null }

export function summarize(
  suite: TextSuite, runs: readonly (readonly { id: string; wrong: string[] | null; refersToWrong: boolean | null; ms: number }[])[],
): RunSummary {
  const all = runs.flat();
  const sorted = all.map((r) => r.ms).sort((a, b) => a - b);
  const flips = suite.cases.filter((c) => new Set(runs.map((run) => {
    const r = run.find((x) => x.id === c.id);
    return r?.wrong === null ? 'format' : (r?.wrong ?? []).join(',');
  })).size > 1).length;
  return {
    cases: all.length,
    correct: all.filter((r) => r.wrong !== null && r.wrong.length === 0).length,
    refersToRight: all.filter((r) => r.refersToWrong === false).length,
    refersToTotal: all.filter((r) => r.refersToWrong !== null).length,
    formatErrors: all.filter((r) => r.wrong === null).length,
    flips,
    p95Ms: sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!,
  };
}
