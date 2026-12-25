// A6 카드 길 정하기 — 모델이 읽어 낸 할 일(ResolvedAction)을 카드 쓰기 계획으로 바꾼다(에이전트 설계 6절). 순수 함수.
// 모델은 카드 종류·날짜·대상을 정하지 않는다. 여기서 서버 규칙으로 정하고, 쓰기는 card-writer가 매장 쓰기 잠금 안에서 한다.
// - 날짜: whenText를 서버가 다시 읽어(when.ts) 모델 값과 다르면 timeCheck(ST-M4-21, D-157).
// - 대상: refersTo가 b*면 그 예약, 없으면 @bv/scheduling 대상 찾기(하나·여럿·없음, D-146).
// - 같은 연락의 같은 시각은 카드 하나, 원장이 치운 카드와 같은 시각은 다시 만들지 않는다(K-R6).
import type { JudgmentAction } from '@bv/contracts/judgment';
import { matchTargetAppointment } from '@bv/scheduling/target-match';
import type { ResolvedAction } from './text-judgment.ts';
import { fromLocal, localParts, readWhen } from './when.ts';

export interface RouteCard {
  id: string;
  kind: 'booking_registration' | 'inquiry' | 'booking_change' | 'booking_cancel';
  startAt: Date | null;
  /** 대상 예약을 못 찾은 변경·취소 요청을 담은 문의 카드인가. 질문 문의와 다른 카드는 없음(D-88 예외). */
  request?: InquiryRequest | null;
}

export type InquiryRequest = 'change' | 'cancel';

export interface RouteAppointment {
  id: string;
  version: number;
  startAt: Date;
  durationMin: number;
  status: string;
  menuId: string | null;
}

export interface RouteMenu { id: string; name: string; aliases: readonly string[] }

export interface RouteInput {
  timeZone: string;
  /** 받은 시각. 날짜 다시 읽기와 앞으로 예약 판단의 기준. */
  receivedAt: Date;
  knownCustomer: boolean;
  actions: readonly ResolvedAction[];
  /** 같은 상대의 대기 카드. */
  openCards: readonly RouteCard[];
  /** 같은 상대의 최근 원장이 치운 등록 카드 시각(K-R6). */
  dismissedStarts: readonly Date[];
  /** 번호로 확인된 고객의 예약(지난 것 포함, 대상 찾기가 거른다). */
  appointments: readonly RouteAppointment[];
  menus: readonly RouteMenu[];
  /** 통화인가. 조율하다 끝난 통화를 문의 카드로 남길 때 쓴다. */
  onCall?: boolean;
  /** 연락의 글(통화면 받아쓴 글). 오전·오후 없는 시각의 저녁 근거로만 쓴다. */
  contactText?: string | null;
}

export interface CardWhen {
  startAt: Date | null;
  timeCheck: { ruleStartAt: Date | null; modelStartAt: Date | null } | null;
}

/** consult: 시술 없이 상담만인데 매장에 상담 메뉴가 없다 — 메뉴는 비우고 메모에 "상담"(C-R2, AC-AGT-20). */
export interface CardMenu { menuId: string | null; menuText: string | null; menuCheck: boolean; consult?: boolean }

export type CardOp =
  | ({ op: 'create_registration'; actionKey: string; summary: string; nameHint: string | null; durationMin: number | null } & CardWhen & CardMenu)
  | ({ op: 'update_registration'; cardId: string; summary: string; durationMin: number | null } & CardWhen & CardMenu)
  | { op: 'add_reference'; cardId: string; note: 'same' | 'declined' | 'cancel_requested' }
  | { op: 'create_inquiry'; actionKey: string; summary: string; nameHint: string | null; askedStartAt: Date | null; request?: InquiryRequest }
  | ({ op: 'create_change'; actionKey: string; summary: string; target: RouteAppointment | null; candidates: RouteAppointment[]; durationMin: number | null } & CardWhen & CardMenu)
  | { op: 'create_cancel'; actionKey: string; summary: string; target: RouteAppointment | null; candidates: RouteAppointment[] }
  | { op: 'supersede_inquiry'; cardId: string };

export interface RoutePlan {
  ops: CardOp[];
  /** 연락의 마지막 상태. 카드를 하나라도 쓰면 structured. */
  status: 'structured' | 'context' | 'ignored';
  filterReason: 'judged_non_booking' | null;
}

const MINUTE = 60_000;

export function planRoute(input: RouteInput): RoutePlan {
  const ops: CardOp[] = [];
  const pending = (kind: RouteCard['kind']) => input.openCards.filter((card) => card.kind === kind);
  const cardOf = (action: ResolvedAction) => action.refersToId?.kind === 'card' ? input.openCards.find((c) => c.id === action.refersToId!.id) ?? null : null;
  const appointmentOf = (action: ResolvedAction) => action.refersToId?.kind === 'appointment'
    ? input.appointments.find((a) => a.id === action.refersToId!.id) ?? null : null;
  let negotiating: { action: ResolvedAction; card: RouteCard | null; askedStartAt: Date | null } | null = null;
  const seenStarts = new Set<number>();
  const lostTargets = new Set<string>();
  const referenced = new Set<string>();
  const refer = (cardId: string, note: 'same' | 'declined' | 'cancel_requested') => {
    if (referenced.has(`${cardId}:${note}`)) return;
    referenced.add(`${cardId}:${note}`);
    ops.push({ op: 'add_reference', cardId, note });
  };

  for (const action of input.actions) {
    const when = readCardWhen(action, input);
    const menu = matchMenu(action.menuHint, input.menus);
    const card = cardOf(action);
    // 통화로 시각을 조율하다 끝났으면(proposed) 문의다(M4 "문의: 조율하는 중"). 다른 카드 일이 없을 때 아래에서 문의 카드로 남긴다.
    // 대기 등록 카드를 가리키면 그 카드가 이미 원장에게 보이므로 건드리지 않는다(답변 보류 M10-03).
    // ASSUMPTION: 통화에서 묻기만 하고 그 시각은 안 된다고 끝난 문의(inquiry + declined)도 같다 — 손님은 아직 원한다(G-24).
    // ASSUMPTION: 글(문자·카톡)의 proposed는 전처럼 카드 없이 맥락으로 둔다. 원장이 보낸 제안 글마다 카드가 생기지 않게.
    if (input.onCall === true && card?.kind !== 'booking_registration'
      && (action.agreement === 'proposed' || (action.kind === 'inquiry' && action.agreement === 'declined'))) {
      negotiating ??= { action, card, askedStartAt: askedAt(when) };
      continue;
    }
    if (action.agreement === 'proposed') continue;
    // ASSUMPTION(O4): 손님이 거절하면 대기 카드에 참조만 더한다. 자동으로 닫지 않는다(원장이 치움).
    // 단, 예약 취소("목요일 거 취소해 주세요")에 모델이 declined를 붙여도 아래에서 카드로 남긴다 — 지시문이 "취소할게요"를
    // declined 예로 들어 모델이 자주 그렇게 낸다. 건너뛰면 원장이 손님의 취소를 못 본다(합성 평가 X20·Y01).
    // 취소할 예약을 못 찾아도 같다(문의 카드, D-146·M4-R11 — K01·K02). 원장 제안을 거절한 말은 booking_create + declined로 온다.
    if (action.agreement === 'declined' && !(action.kind === 'booking_cancel' && card === null)) {
      if (card) refer(card.id, 'declined');
      continue;
    }

    if (action.kind === 'booking_create' || (action.kind === 'booking_change' && card?.kind === 'booking_registration')) {
      if (card?.kind === 'booking_registration') {
        // 대기 등록 카드를 가리키면 그 카드를 고친다(K-R3). 시각이 같고 메뉴도 말하지 않았으면 근거만 더한다.
        // 시각이 같아도 메뉴를 새로 말했으면(상담만 포함, AC-AGT-20) 고친다.
        const menuSaid = menu.menuText !== null || menu.consult === true;
        if (sameInstant(card.startAt, when.startAt) && when.timeCheck === null && !menuSaid) refer(card.id, 'same');
        else ops.push({ op: 'update_registration', cardId: card.id, summary: action.summary, durationMin: action.durationMin, ...when, ...menu });
        continue;
      }
      // 새 예약은 이어받은 문의를 끝내지만, 취소 요청은 따로 처리할 일이라 남긴다(D-88).
      // ASSUMPTION: 모델이 그 문의 카드를 가리키면(refersTo) 그 연락을 이어받은 것으로 본다.
      if (card?.kind === 'inquiry' && card.request !== 'cancel') ops.push({ op: 'supersede_inquiry', cardId: card.id });
      const appointment = appointmentOf(action);
      if (appointment) {
        // 예정 예약을 가리키며 "예약할게요"는 그 예약 확인이다. 시각이 다를 때만 변경 카드.
        if (!sameInstant(appointment.startAt, when.startAt) && when.startAt !== null) {
          ops.push({ op: 'create_change', actionKey: action.key, summary: action.summary, target: appointment, candidates: [], durationMin: action.durationMin, ...when, ...menu });
        }
        continue;
      }
      createRegistration(action, when, menu);
      continue;
    }

    if (action.kind === 'booking_change' || action.kind === 'booking_cancel') {
      if (card && action.kind === 'booking_cancel') {
        refer(card.id, 'cancel_requested');
        continue;
      }
      if (card) {
        refer(card.id, 'same');
        continue;
      }
      const found = appointmentOf(action);
      const match = found ? { kind: 'one' as const, appointment: found } : matchTargetAppointment(input.appointments, hintOf(action), input.receivedAt, input.timeZone);
      if (match.kind !== 'none') {
        const target = match.kind === 'one' ? match.appointment : null;
        const candidates = match.kind === 'many' ? match.candidates : [];
        if (action.kind === 'booking_cancel') ops.push({ op: 'create_cancel', actionKey: action.key, summary: action.summary, target, candidates });
        else ops.push({ op: 'create_change', actionKey: action.key, summary: action.summary, target, candidates, durationMin: action.durationMin, ...when, ...menu });
        continue;
      }
      // 대상 예약이 없으면(모르는 번호 포함) 문의 카드(D-146·D-147). 새 예약으로 넘겨짚지 않는다. 변경이면 옮기려는 시각을 물어본 시각으로 남긴다.
      // 취소는 대기 등록 카드가 하나면 그 카드에 참조한다.
      // 손님이 말한 날이 그 카드의 날과 다르면 다른 예약 이야기다 — 엉뚱한 카드에 취소 표시를 붙이지 않는다.
      const registrations = pending('booking_registration').filter((c) => onHintedDay(action, c));
      if (action.kind === 'booking_cancel' && registrations.length === 1) refer(registrations[0]!.id, 'cancel_requested');
      else {
        // 한 예약을 옮길 후보 시각이 여럿이면("화요일이나 목요일로") 판단이 여러 개 온다. 카드는 대상마다 한 장(M4-R11)이라 첫 번째만 남긴다.
        const lost = JSON.stringify([action.kind, action.nameHint, hintOf(action)]);
        if (lostTargets.has(lost)) continue;
        lostTargets.add(lost);
        // 서버와 모델이 시각을 다르게 읽었으면(timeCheck) 비워 둔다 — 모델 시각이 [가능] 답장 초안에 그대로 들어가지 않게. 원장이 원문을 보고 고른다.
        const change = action.kind === 'booking_change';
        ops.push({ op: 'create_inquiry', actionKey: action.key, summary: action.summary, nameHint: action.nameHint,
          askedStartAt: change ? when.startAt : null, request: change ? 'change' : 'cancel' });
      }
      continue;
    }

    inquire(action, card, askedAt(when));
  }
  if (negotiating !== null && ops.length === 0) inquire(negotiating.action, negotiating.card, negotiating.askedStartAt);

  // 같은 손님 문의 뒤 예약 카드가 생기면 문의는 대체됨(K-R4). 대상을 못 찾은 변경·취소 요청은 다른 새 예약으로 끝나지 않는다(D-88 예외).
  if (ops.some((op) => op.op === 'create_registration')) {
    for (const inquiry of pending('inquiry')) {
      if (inquiry.request) continue;
      if (!ops.some((op) => op.op === 'supersede_inquiry' && op.cardId === inquiry.id)) ops.push({ op: 'supersede_inquiry', cardId: inquiry.id });
    }
  }

  if (ops.length > 0) return { ops: ops.map(fitCard), status: 'structured', filterReason: null };
  if (input.actions.length === 0 && !input.knownCustomer) return { ops, status: 'ignored', filterReason: 'judged_non_booking' };
  return { ops, status: 'context', filterReason: null };

  /** 문의 카드 한 장. 가리킨 카드나 대기 문의 카드가 있으면 근거만 더한다. */
  function inquire(action: ResolvedAction, card: RouteCard | null, askedStartAt: Date | null): void {
    const inquiry = card ?? pending('inquiry')[0] ?? null;
    if (inquiry) refer(inquiry.id, 'same');
    else ops.push({ op: 'create_inquiry', actionKey: action.key, summary: action.summary, nameHint: action.nameHint, askedStartAt });
  }

  function createRegistration(action: ResolvedAction, when: CardWhen, menu: CardMenu): void {
    const at = when.startAt ?? when.timeCheck?.modelStartAt ?? null;
    if (at !== null) {
      if (input.dismissedStarts.some((d) => sameInstant(d, at))) return;
      if (seenStarts.has(at.getTime())) return;
      seenStarts.add(at.getTime());
      const existing = pending('booking_registration').find((c) => sameInstant(c.startAt, at));
      if (existing) {
        refer(existing.id, 'same');
        return;
      }
    }
    ops.push({ op: 'create_registration', actionKey: action.key, summary: action.summary,
      nameHint: action.nameHint, durationMin: action.durationMin, ...when, ...menu });
  }

  /** 취소·변경 단서의 날짜가 카드 날짜와 맞는가. 어느 한쪽 날짜를 모르면 맞는 것으로 본다. */
  function onHintedDay(action: ResolvedAction, card: RouteCard): boolean {
    const { date } = hintOf(action);
    return date === null || card.startAt === null || localParts(card.startAt, input.timeZone).date === date;
  }
}

/**
 * 카드 칸 한도(서버 readPayload와 같다): 요약 200자, 적힌 시술명 100자, 손님 이름 50자.
 * 판정 계약은 menuHint를 200자까지 받는다 — 넘치면 카드 쓰기가 던져 그 연락이 멈췄다(#321·#322 리뷰).
 */
export const CARD_TEXT_LIMITS = { summary: 200, menuText: 100, nameHint: 50 } as const;

/** 한도를 넘으면 끝을 "…"로 바꿔 한도 안에 맞춘다(글자 단위, 앞뒤 공백 정리). */
export function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  const chars = [...trimmed];
  return chars.length <= limit ? trimmed : `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

function fitCard(op: CardOp): CardOp {
  const fitted = { ...op };
  if ('summary' in fitted) fitted.summary = clip(fitted.summary, CARD_TEXT_LIMITS.summary);
  if ('menuText' in fitted && fitted.menuText !== null) fitted.menuText = clip(fitted.menuText, CARD_TEXT_LIMITS.menuText);
  if ('nameHint' in fitted && fitted.nameHint !== null) fitted.nameHint = clip(fitted.nameHint, CARD_TEXT_LIMITS.nameHint);
  return fitted;
}

const askedAt = (when: CardWhen): Date | null => when.startAt ?? when.timeCheck?.modelStartAt ?? null;

const HALF_DAY_WORD = /오전|아침|새벽|오후|낮|저녁|밤/;
const EVENING_TALK = /늦게|늦은|저녁|밤|오후|퇴근/g;
// "저녁은 안 되고", "늦게 연락드려", "저녁에 다시 전화드릴게요"는 저녁에 온다는 말이 아니다("저녁에 봐요"는 온다는 말이다).
const NOT_EVENING = /^(늦게|늦은|저녁|밤|오후|퇴근)([^.?!\n]{0,10}(안|못|말고|빼고|어렵|힘들|곤란|불가|아니|없)|\s*(봤|봐)|(쯤|에|에는|이나|후|하고|\s|다시|제가|저희가|한번|꼭|바로){0,6}(연락|전화|통화|문자|톡|답|확인))/;
const MORNING_TALK = /오전|아침|새벽|일찍/;

/**
 * 오전·오후 없이 "8시 반"이라고 했고 모델이 저녁으로 읽었고, 그 연락에 저녁 이야기만 있으면 저녁이 맞다.
 * readWhen은 8~11시를 근거 없이 오전으로 두기 때문에, 이때 견주면 늘 어긋난다. 근거가 없거나 아침 이야기도 있으면
 * 전처럼 시각 확인을 붙인다 — 통화 합의는 원장 확인 없이 바로 반영될 수 있다(auto-apply).
 */
function eveningByTalk(whenText: string | null, ruleTime: string | null, modelTime: string | null, contactText: string | null | undefined): boolean {
  if (!whenText || !ruleTime || !modelTime || !contactText || HALF_DAY_WORD.test(whenText)) return false;
  const [hour, minute] = ruleTime.split(':');
  return Number(hour) >= 8 && Number(hour) <= 11 && modelTime === `${Number(hour) + 12}:${minute}`
    && saysEvening(contactText) && !MORNING_TALK.test(contactText);
}

/** 마지막에 나온 저녁 이야기로 정한다 — "늦게는 안 되죠?" 뒤에 "늦게라도 오세요"로 끝나면 저녁이다. */
function saysEvening(text: string): boolean {
  const last = [...text.matchAll(EVENING_TALK)].at(-1);
  return last !== undefined && !NOT_EVENING.test(text.slice(last.index));
}

/** 모델 date·time과 서버가 다시 읽은 whenText를 견준다. 날짜나 시각 하나라도 서로 다르면 timeCheck. */
export function readCardWhen(action: Pick<JudgmentAction, 'whenText' | 'date' | 'time'>, input: Pick<RouteInput, 'receivedAt' | 'timeZone' | 'contactText'>): CardWhen {
  const read = readWhen(action.whenText, input.receivedAt, input.timeZone);
  const rule = eveningByTalk(action.whenText, read.time, action.time, input.contactText) ? { ...read, time: action.time } : read;
  const modelStartAt = action.date !== null && action.time !== null ? fromLocal(action.date, action.time, input.timeZone) : null;
  const ruleDate = rule.date ?? action.date;
  const ruleTime = rule.time ?? action.time;
  const ruleStartAt = ruleDate !== null && ruleTime !== null ? fromLocal(ruleDate, ruleTime, input.timeZone) : null;
  const disagree = (rule.date !== null && action.date !== null && rule.date !== action.date)
    || (rule.time !== null && action.time !== null && rule.time !== action.time);
  if (disagree) return { startAt: null, timeCheck: { ruleStartAt, modelStartAt } };
  return { startAt: modelStartAt ?? ruleStartAt, timeCheck: null };
}

/** 시술 없이 상담만을 뜻하는 시술명(띄어쓰기 뺀 뒤). ASSUMPTION: 모델이 menuHint에 "상담"·"상담만"처럼 적는다. */
const CONSULT_ONLY = /^(피부|첫|무료)?상담(만|만요|받기|만받기|하기)?$/;

/** 띄어쓰기·기호를 빼고 견주는 꼴(M4-R9 ②). 별칭도 이 꼴로 저장한다(057: 별칭에 띄어쓰기 없음). */
export function menuKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 메뉴 맞추기 5단계(M4-R9, D-155). ①~③은 그 메뉴, ④·⑤는 추천이라 "메뉴 확인", 못 맞추면 적힌 이름 + "메뉴 확인".
 * ① 글자가 같음 ② 띄어쓰기·기호를 빼면 같음 ③ 원장이 전에 고른 별칭(M4-R13) ④ 한쪽 이름이 다른 쪽을 포함하는 메뉴가 하나뿐
 * ⑤ 첫 낱말이 같은 메뉴가 하나뿐. 한 글자 이름·낱말은 ④·⑤에 쓰지 않는다. 상담만(C-R2)은 ③ 뒤에 본다.
 * ASSUMPTION: ⑤ "첫 낱말이 같음" = 적힌 이름의 첫 낱말이 메뉴 이름의 어느 낱말과 같거나, 메뉴 이름의 첫 낱말이 적힌 이름의 어느 낱말과 같음
 * (AC-AGT-19 "복부 관리" → "슬리밍 복부"를 추천으로 맞추려고). ④·⑤ 후보가 여럿이면 못 맞춤.
 */
export function matchMenu(hint: string | null, menus: readonly RouteMenu[]): CardMenu {
  if (hint === null || hint.trim() === '') return { menuId: null, menuText: null, menuCheck: false };
  const text = hint.trim();
  const sure = (m: RouteMenu): CardMenu => ({ menuId: m.id, menuText: text, menuCheck: false });
  const guess = (m: RouteMenu): CardMenu => ({ menuId: m.id, menuText: text, menuCheck: true });
  const exact = menus.find((m) => m.name.trim() === text);
  if (exact) return sure(exact);
  const wanted = menuKey(text);
  const bare = menus.find((m) => menuKey(m.name) === wanted && wanted !== '');
  if (bare) return sure(bare);
  const alias = menus.find((m) => m.aliases.some((a) => menuKey(a) === wanted && wanted !== ''));
  if (alias) return sure(alias);
  if (CONSULT_ONLY.test(wanted)) {
    const consults = menus.filter((m) => [m.name, ...m.aliases].some((n) => menuKey(n).includes('상담')));
    if (consults.length === 1) return sure(consults[0]!);
    if (consults.length === 0) return { menuId: null, menuText: null, menuCheck: false, consult: true };
  }
  const long = (n: string) => menuKey(n).length > 1;
  const within = menus.filter((m) => [m.name, ...m.aliases].some((n) => long(n) && wanted.length > 1
    && (wanted.includes(menuKey(n)) || menuKey(n).includes(wanted))));
  if (within.length === 1) return guess(within[0]!);
  // 첫 낱말은 한 글자를 빼기 전에 고른다 — "등 관리"의 첫 낱말은 "등"(한 글자라 ⑤에 안 씀)이지 "관리"가 아니다(dev 12/20, "얼굴 관리" → 등 관리 추천 버그).
  const tokens = (n: string) => n.normalize('NFKC').toLowerCase().split(/[\s\p{P}\p{S}]+/u).filter((w) => w !== '');
  const firstOf = (n: string) => { const w = tokens(n)[0]; return w !== undefined && w.length > 1 ? w : undefined; };
  const words = (n: string) => tokens(n).filter((w) => w.length > 1);
  const mine = words(text);
  const myFirst = firstOf(text);
  const first = menus.filter((m) => {
    const theirFirst = firstOf(m.name);
    return (myFirst !== undefined && words(m.name).includes(myFirst)) || (theirFirst !== undefined && mine.includes(theirFirst));
  });
  if (first.length === 1) return guess(first[0]!);
  return { menuId: null, menuText: text, menuCheck: true };
}

function hintOf(action: ResolvedAction): { date: string | null; time: string | null } {
  return { date: action.target?.date ?? null, time: action.target?.time ?? null };
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  return a !== null && b !== null && Math.abs(a.getTime() - b.getTime()) < MINUTE;
}
