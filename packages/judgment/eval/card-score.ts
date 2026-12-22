// 카드 기준 채점 — 원장에게 실제로 뜨는 카드가 같으면 정답. 원본 칸 채점(scoreText)과 나란히 보고한다(대신하지 않는다).
// 모델 답과 정답을 같은 서버 규칙(planRoute)에 넣어 나온 카드 계획을 견준다. 예: 예정 예약이 없는데 모델이 booking_change를 내면
// 서버는 등록 카드("기존 일정 변경 요청")로 보낸다 — 원본 칸은 오답이지만 원장이 받는 카드는 같다.
// 견주는 것: 카드 일(등록·고치기·참조·문의·변경·취소·문의 대체), 가리킨 카드·예약, 카드 시각(등록·고치기·변경). 요약·이름·메뉴·변경 요청 표시는 보지 않는다.
// 정답 카드의 날짜·시각은 정답 칸에서 읽고, 적지 않은 칸은 무엇이든 맞는 것으로 본다(scoreText와 같은 원칙).
import type { JudgmentAction, JudgmentResult } from '@bv/contracts/judgment';
import { planRoute, type CardOp, type RouteInput } from '../src/routing.ts';
import { resolveRefersTo } from '../src/text-judgment.ts';
import type { ExpectedText, ExpectedTextAction } from './score.ts';
import type { TextCase, TextSuite } from './text-cases.ts';

type RouteBase = Omit<RouteInput, 'actions'>;

const local = (at: string) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(at) ? at : `${at.length === 16 ? `${at}:00` : at}+09:00`);

/** 사례 → 카드 계획에 넣을 맥락. 대기 카드·예정 예약의 id는 사례 key(c1·b1)다(caseBundle과 같음). */
export function caseRouteBase(suite: TextSuite, item: TextCase): RouteBase {
  return {
    timeZone: suite.timeZone,
    receivedAt: new Date(item.now ?? suite.now),
    knownCustomer: item.knownCustomer,
    openCards: (item.openCards ?? []).map((c) => ({ id: c.key, kind: c.kind, startAt: c.startAt === null ? null : local(c.startAt) })),
    dismissedStarts: [],
    appointments: (item.appointments ?? []).map((a) => ({ id: a.key, version: 1, startAt: local(a.startAt), durationMin: 60, status: 'scheduled', menuId: null })),
    menus: suite.menuNames.map((name) => ({ id: name, name, aliases: [] })),
    onCall: item.channel === 'call',
    contactText: item.text,
  };
}

const identity = (base: RouteBase) => Object.fromEntries([...base.openCards, ...base.appointments].map((x) => [x.id, x.id]));

/** 카드 한 장의 모양: [일, 가리킨 것, 날짜, 시각]. '*'는 무엇이든 맞음. */
type Shape = [string, string, string, string];

function shapeOf(op: CardOp, timeZone: string, want?: { date: string; time: string }): Shape {
  // 서버가 모델 시각과 다르게 읽은 카드(timeCheck)는 원장에게 '시각 확인' 카드로 간다 — 모델 시각으로 복원해 정상 카드와 같게 보지 않는다(#376 리뷰).
  const check = 'timeCheck' in op && op.timeCheck != null;
  const at = 'startAt' in op ? op.startAt ?? null : null;
  const [date, time] = check ? ['시각 확인', '시각 확인'] : at === null ? ['-', '-'] : new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(at).split(' ') as [string, string];
  const dated = op.op === 'create_registration' || op.op === 'update_registration' || op.op === 'create_change';
  const ref = 'cardId' in op ? op.cardId : 'target' in op ? op.target?.id ?? '-' : '-';
  const name = op.op === 'add_reference' ? `${op.op}:${op.note}` : op.op;
  return [name, ref, dated ? want?.date ?? date : '', dated ? want?.time ?? time : ''];
}

function expectedAction(w: ExpectedTextAction, i: number): JudgmentAction {
  return {
    key: `e${i + 1}`, kind: w.kind ?? 'booking_create', summary: '', nameHint: null, whenText: null,
    date: w.date ?? null, time: w.time ?? null, durationMin: null, menuHint: null,
    target: w.target === undefined ? null : { whenText: null, date: w.target.date ?? null, time: w.target.time ?? null },
    refersTo: w.refersTo ?? null, agreement: w.agreement ?? 'requested',
  };
}

/** 정답 카드의 날짜·시각은 정답 칸 그대로. 시각을 적지 않았으면 날짜·시각 모두 '*'(시각 없는 카드는 날짜도 없다 — 원본 칸 채점이 날짜를 본다). */
function wantWhen(w: ExpectedTextAction): { date: string; time: string } {
  if (w.time === undefined) return { date: '*', time: '*' };
  if (w.time === null) return { date: '-', time: '-' };
  return { date: w.date === undefined ? '*' : w.date ?? '-', time: w.time };
}

/** 정답이 만들 카드 모양들. 정답 항목마다 따로 계획해 그 항목의 비워 둔 칸을 '*'로 둔다. */
export function expectedShapes(expected: ExpectedText, base: RouteBase): Shape[] {
  const seen = new Set<string>();
  const shapes: Shape[] = [];
  expected.actions.forEach((w, i) => {
    const action = expectedAction(w, i);
    const ops = planRoute({ ...base, actions: resolveRefersTo({ ruleVersion: '', threadState: 'open', actions: [action] }, identity(base)) }).ops;
    for (const op of ops) {
      const shape = shapeOf(op, base.timeZone, wantWhen(w));
      if (op.op === 'supersede_inquiry' && seen.has(shape.join('|'))) continue;
      seen.add(shape.join('|'));
      shapes.push(shape);
    }
  });
  return shapes;
}

/** 모델 답이 만들 카드 모양들. openItemMap은 요청의 것(c1·b1 → 사례 key). */
export function actualShapes(actual: JudgmentResult, base: RouteBase, openItemMap: Readonly<Record<string, string>>): Shape[] {
  return planRoute({ ...base, actions: resolveRefersTo(actual, openItemMap) }).ops.map((op) => shapeOf(op, base.timeZone));
}

const fits = (want: Shape, got: Shape) => want.every((v, i) => v === '*' || v === got[i]);

/** 틀린 카드 목록. 빈 배열이면 원장이 받는 카드가 정답과 같다. */
export function scoreCards(want: readonly Shape[], got: readonly Shape[]): string[] {
  if (want.length !== got.length) return [`cards:count(${want.length}≠${got.length})`];
  const left = [...got];
  const wrong: string[] = [];
  for (const w of want) {
    const at = left.findIndex((g) => fits(w, g));
    if (at < 0) wrong.push(`card:${w[0]}`);
    else left.splice(at, 1);
  }
  return wrong;
}

/** 사례 하나를 카드 기준으로 채점. */
export function scoreCaseCards(suite: TextSuite, item: TextCase, actual: JudgmentResult, openItemMap: Readonly<Record<string, string>>): string[] {
  const base = caseRouteBase(suite, item);
  return scoreCards(expectedShapes(item.expect, base), actualShapes(actual, base, openItemMap));
}
