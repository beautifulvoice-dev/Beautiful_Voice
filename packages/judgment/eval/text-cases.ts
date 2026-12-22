// 글 판정 평가 세트(texts.json) 한 건 → 작업자가 모델에 보내는 것과 같은 맥락(ContextBundle). 모델을 부르지 않는 순수 함수.
// 맥락 없이(withContext=false)는 앞 연락·대기 카드·예정 예약을 비운다 — 맥락 컨트롤 효과를 숫자로 보려고(설계 9절).
import type { ContactChannel, ContextBundle, OpenCardKind } from '../src/context.ts';
import type { ExpectedText } from './score.ts';

export interface TextCase {
  id: string;
  tag: string;
  /** 이 사례의 '지금'. 없으면 세트의 now(실제 로그 사례는 받은 시각마다 다르다). */
  now?: string;
  /** 이 사례의 휴무일. 없으면 세트의 closedDates. */
  closedDates?: string[];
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
    closedDates: item.closedDates ?? suite.closedDates,
    knownCustomer: item.knownCustomer,
  };
}

/** 토큰 수(공급자 usage). output은 생각 토큰을 포함한다(OpenAI 호환 completion_tokens). */
export interface TokenUsage { input: number; output: number; reasoning: number }

/**
 * 한 번 돌린 한 사례. wrong: 원본 칸 채점(null이면 답을 못 받음), cardWrong: 카드 기준 채점, infra: 공급자 오류·시간 초과로 답을 못 받음.
 * retryWrong: 형식 오류 뒤 한 번 더 물은 답의 채점(--retry-format일 때만). 본 정확도에는 넣지 않고 따로 센다.
 */
export interface RunRow {
  id: string; wrong: string[] | null; refersToWrong: boolean | null; ms: number; infra?: boolean; cardWrong?: string[] | null;
  usage?: TokenUsage; retryWrong?: string[] | null;
  /** 형식 오류 뒤 다시 묻기가 공급자 오류로 끝남. 첫 답의 형식 오류는 그대로 센다(infra가 아니다). */
  retryInfra?: boolean;
}

const KIND_LABEL: Record<string, string> = { booking_create: '등록', booking_change: '변경', booking_cancel: '취소', inquiry: '문의' };

/** 종류별 표의 묶음 — 정답 첫 항목의 종류(없으면 '할 일 없음')와 통화/글. */
export function caseGroup(item: TextCase): string {
  const first = item.expect.actions[0];
  const kind = first === undefined ? '할 일 없음' : KIND_LABEL[first.kind ?? 'booking_create'] ?? String(first.kind);
  return `${kind}·${item.channel === 'call' ? '통화' : '글'}`;
}

/** 묶음마다 회차 수와 정답 수(원본 칸 채점). 묶음 이름 순. */
export function byGroup(suite: TextSuite, runs: readonly (readonly RunRow[])[]): { group: string; runs: number; correct: number }[] {
  const groupOf = new Map(suite.cases.map((c) => [c.id, caseGroup(c)]));
  const table = new Map<string, { runs: number; correct: number }>();
  for (const r of runs.flat()) {
    const g = groupOf.get(r.id) ?? '?';
    const row = table.get(g) ?? { runs: 0, correct: 0 };
    row.runs += 1;
    if (r.wrong !== null && r.wrong.length === 0) row.correct += 1;
    table.set(g, row);
  }
  return [...table].map(([group, v]) => ({ group, ...v })).sort((a, b) => a.group.localeCompare(b.group));
}

/** 여러 번 돌린 결과 요약. 손님 글·모델 답 글은 넣지 않는다(정오답·칸 이름만). */
export interface RunSummary {
  cases: number; correct: number; refersToRight: number; refersToTotal: number; formatErrors: number; flips: number; p95Ms: number | null;
  /** 공급자 오류·시간 초과(다시 물어도 실패). 판정 정확도 분모에는 들어가고, 아래 answered에서는 빠진다. */
  infraErrors: number;
  /** 답을 받은 회차(공급자 실패 뺌). */
  answered: number;
  /** 원장에게 뜨는 카드가 정답과 같은 회차. */
  cardCorrect: number;
  /** 형식 오류였다가 한 번 더 물어 정답이 된 회차(--retry-format). */
  fixedByFormatRetry: number;
  /** 형식 오류 뒤 다시 묻기가 공급자 오류로 끝난 회차. */
  formatRetryInfra: number;
  /** usage를 받은 회차의 토큰 합(다시 물은 호출 포함). */
  tokens: TokenUsage & { calls: number };
}

export function summarize(suite: TextSuite, runs: readonly (readonly RunRow[])[]): RunSummary {
  const all = runs.flat();
  const sorted = all.filter((r) => !r.infra).map((r) => r.ms).sort((a, b) => a - b);
  // 흔들림은 답을 받은 회차끼리만 견준다(공급자 실패는 판정이 흔들린 게 아니다).
  const flips = suite.cases.filter((c) => new Set(runs.map((run) => run.find((x) => x.id === c.id)).filter((r) => r !== undefined && !r.infra)
    .map((r) => (r!.wrong === null ? 'format' : r!.wrong.join(',')))).size > 1).length;
  const infraErrors = all.filter((r) => r.infra).length;
  return {
    cases: all.length,
    correct: all.filter((r) => r.wrong !== null && r.wrong.length === 0).length,
    refersToRight: all.filter((r) => r.refersToWrong === false).length,
    refersToTotal: all.filter((r) => r.refersToWrong !== null).length,
    formatErrors: all.filter((r) => r.wrong === null && !r.infra).length,
    flips,
    p95Ms: sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!,
    infraErrors,
    answered: all.length - infraErrors,
    cardCorrect: all.filter((r) => r.cardWrong !== undefined && r.cardWrong !== null && r.cardWrong.length === 0).length,
    fixedByFormatRetry: all.filter((r) => r.wrong === null && !r.infra && r.retryWrong?.length === 0).length,
    formatRetryInfra: all.filter((r) => r.retryInfra === true).length,
    tokens: all.reduce((t, r) => (r.usage === undefined ? t : {
      input: t.input + r.usage.input, output: t.output + r.usage.output, reasoning: t.reasoning + r.usage.reasoning, calls: t.calls + 1,
    }), { input: 0, output: 0, reasoning: 0, calls: 0 }),
  };
}
