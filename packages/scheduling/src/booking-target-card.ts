// A6 변경·취소 카드의 수락·목록 판정 — 순수 함수. S05 /accept·/preview와 대기 목록이 부른다(계약 #249).
// DB·시계·HTTP를 모른다. 대상 예약은 호출부가 매장 쓰기 잠금 안에서 다시 읽어 넘긴다.
// 예약 쓰기는 손 입력과 같은 도메인 함수(예약 바꾸기·상태 바꾸기)가 한다 — 여기는 판정만.
import { toLocalParts, type CardFields } from "./card-acceptance.ts";

/** 카드를 만들 때의 대상 예약 값. 카드 payload에 담겨 목록·수락에서 지금 예약과 견준다. */
export interface TargetSnapshot {
  appointmentId: string;
  version: number;
  startAt: Date;
  durationMin: number;
  status: string;
  menuId: string | null;
}

/** 잠금 안에서 다시 읽은 지금 예약. 없어졌으면 null. */
export interface CurrentAppointment {
  id: string;
  startAt: Date;
  durationMin: number;
  status: string;
}

export interface ChangeCancelCard {
  kind: "booking_change" | "booking_cancel";
  /** 대상이 하나로 정해졌으면 그 예약. 아니면 null이고 candidates에서 고른다(D-146). */
  target: TargetSnapshot | null;
  candidates: readonly TargetSnapshot[];
  /** 변경 카드의 새 시각. null이면 시각은 그대로. 취소 카드는 null. */
  startAt: Date | null;
  /** 변경 카드의 새 길이. null이면 대상 예약 길이 그대로. */
  durationMin: number | null;
  /** 변경 카드의 새 메뉴. null이면 대상 예약 메뉴 그대로. */
  menuId: string | null;
  /** 규칙과 모델이 읽은 날짜가 다르다(D-157). 원장이 하나를 골라야 수락된다. */
  timeCheck: { ruleStartAt: Date | null; modelStartAt: Date | null } | null;
}

/** 수락 본문 중 판정에 쓰는 칸(계약 BookingAcceptRequest). 형식 검사는 호출부가 먼저 한다. */
export interface ChangeCancelBody {
  targetAppointmentId?: string;
  changes?: {
    customerId?: string; customerName?: string; customerPhone?: string;
    startAt?: string; durationMin?: number; menuId?: string; memo?: string; sendConfirmation?: boolean;
  };
  clearedBlanks?: readonly string[];
}

export type FieldError = { field: string; code: "REQUIRED" | "INVALID" | "NOT_ALLOWED" };
export type BodyCheck = { ok: true; target: TargetSnapshot } | { ok: false; fields: FieldError[] };

/** J1: 어느 예약을 바꾸거나 취소하는지. 대상 카드에 id를 보내면 NOT_ALLOWED, 후보 카드는 고른 후보만. */
export function resolveTargetChoice(card: ChangeCancelCard, body: Pick<ChangeCancelBody, "targetAppointmentId">): BodyCheck {
  const chosen = body.targetAppointmentId;
  const fail = (code: FieldError["code"]): BodyCheck => ({ ok: false, fields: [{ field: "targetAppointmentId", code }] });
  // 서버가 만든 카드는 대상 하나 또는 후보 목록 중 하나만 갖는다. 둘 다면 잘못 저장된 카드다.
  if (card.target && card.candidates.length > 0) throw new RangeError("a card has either a target or candidates, not both");
  if (card.target) return chosen === undefined ? { ok: true, target: card.target } : fail("NOT_ALLOWED");
  if (chosen === undefined) return fail("REQUIRED");
  const found = card.candidates.find((c) => c.appointmentId === chosen);
  return found ? { ok: true, target: found } : fail("INVALID");
}

const CHANGE_FORBIDDEN = ["customerId", "customerName", "customerPhone", "memo"] as const;
const CANCEL_ALLOWED = new Set(["sendConfirmation"]);

/**
 * J2: 변경·취소 카드 수락 본문의 카드 값에 달린 422(VALIDATION_FAILED fields)를 한꺼번에 낸다.
 * 변경: 손님 칸·메모·clearedBlanks(빈 배열 말고)는 NOT_ALLOWED(메모는 원래 예약 메모를 덮지 않게 캘린더에서), timeCheck면 startAt REQUIRED.
 * 취소: changes에 sendConfirmation 말고는 NOT_ALLOWED, clearedBlanks도 NOT_ALLOWED.
 */
export function checkChangeCancelBody(card: ChangeCancelCard, body: ChangeCancelBody): BodyCheck {
  const choice = resolveTargetChoice(card, body);
  const fields: FieldError[] = choice.ok ? [] : [...choice.fields];
  const changes = body.changes ?? {};
  if (card.kind === "booking_change") {
    for (const f of CHANGE_FORBIDDEN) if (changes[f] !== undefined) fields.push({ field: f, code: "NOT_ALLOWED" });
    if (card.timeCheck && changes.startAt === undefined) fields.push({ field: "startAt", code: "REQUIRED" });
  } else {
    for (const f of Object.keys(changes)) {
      if (!CANCEL_ALLOWED.has(f) && changes[f as keyof typeof changes] !== undefined) fields.push({ field: f, code: "NOT_ALLOWED" });
    }
  }
  // 빈 배열은 아무것도 확인하지 않으니 받는다(등록 카드와 같은 수락 폼이 늘 []를 붙여 보내도 되게).
  if (body.clearedBlanks !== undefined && body.clearedBlanks.length > 0) fields.push({ field: "clearedBlanks", code: "NOT_ALLOWED" });
  return fields.length === 0 && choice.ok ? choice : { ok: false, fields };
}

/**
 * 변경 카드에서 원장이 본 값 — classifyAcceptance(seen, final)의 seen 자리에 넣는다(final도 같은 함수로 만든다).
 * 카드에서 null인 칸(그대로)은 대상 예약 값이 본 값이다. 날짜 후보(timeCheck)는 빈 칸처럼 null이라 고르기는 as_is다.
 * 손님은 비교하지 않는다(변경 카드는 손님을 못 바꾼다). 취소 카드는 늘 as_is라 부르지 않는다.
 */
export function changeSeenFields(card: ChangeCancelCard, target: TargetSnapshot, timeZone: string): CardFields {
  const at = card.timeCheck ? null : (card.startAt ?? target.startAt);
  const local = at ? toLocalParts(at, timeZone) : null;
  return {
    customer: null,
    date: local?.date ?? null,
    time: local?.time ?? null,
    durationMin: card.durationMin ?? target.durationMin,
    menuId: card.menuId ?? target.menuId,
  };
}

/**
 * J3: 카드를 만든 뒤 대상 예약이 바뀌었는가 — 목록의 targetChanged와 /accept의 409 TARGET_CHANGED가 같은 함수를 쓴다.
 * 시각(startAt·durationMin)이 바뀌었거나 예정(scheduled)이 아니거나 없어졌으면 참. 메모·담당자만 바뀐 것은 거짓(version은 보지 않는다).
 * ASSUMPTION: 카드 처리는 PM 확인 중(BVphaseweb#102 질문 1).
 */
export function isTargetChanged(snapshot: TargetSnapshot, current: CurrentAppointment | null): boolean {
  if (current === null) return true;
  if (current.id !== snapshot.appointmentId) throw new RangeError("current appointment must be the card target");
  return current.status !== "scheduled"
    || current.startAt.getTime() !== snapshot.startAt.getTime()
    || current.durationMin !== snapshot.durationMin;
}

/**
 * J4: 변경·취소 카드의 만료 시각(지나면 목록에서 알림 없이 빠진다, M5-R5).
 * 대상 시각 = 대상 예약 시각, 후보 카드면 가장 늦은 후보(ASSUMPTION, BVphaseweb#102).
 * 취소 = 대상 시각(D-144). 변경 = 대상 시각과 새 시각 중 이른 쪽(ASSUMPTION, BVphaseweb#102 질문 2) —
 * 새 시각은 날짜 후보가 둘이면 늦은 후보(D-157), 없으면 대상 시각만 본다.
 */
export function changeCancelExpiresAt(card: ChangeCancelCard): Date {
  const targets = card.target ? [card.target] : card.candidates;
  if (targets.length === 0) throw new RangeError("a change or cancel card needs a target or candidates");
  const targetAt = Math.max(...targets.map((t) => t.startAt.getTime()));
  if (card.kind === "booking_cancel") return new Date(targetAt);
  const proposed = card.timeCheck
    ? [card.timeCheck.ruleStartAt, card.timeCheck.modelStartAt].filter((d): d is Date => d !== null).map((d) => d.getTime())
    : card.startAt ? [card.startAt.getTime()] : [];
  return new Date(proposed.length === 0 ? targetAt : Math.min(targetAt, Math.max(...proposed)));
}
