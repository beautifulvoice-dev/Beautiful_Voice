// 카드 수락이 "그대로"인지 "고쳐서"인지 가르는 순수 판정(B8-2, M12-R1·R3).
// 수락 기록(card_outcomes)·하루 숫자(A4)·평가셋 채점(B16)이 같은 함수를 쓴다.
// 비교 칸은 손님·날짜·시각·길이·메뉴 다섯. 메모·확정 문자 켜고 끄기는 비교하지 않는다.
// 값은 ID·숫자·매장 현지 날짜/시각만 받는다. 이름·번호는 다루지 않는다(ST-M12-18).

/** 카드 손님. 고객 후보(명단에 없음)는 수락 때 고객이 된다(M5-R6). 비어 있으면 null. */
export type CardCustomer =
  | { kind: "customer"; customerId: string; createdFromCandidate?: boolean }
  | { kind: "candidate" }
  | null;

export interface CardFields {
  customer: CardCustomer;
  /** 매장 현지 날짜 YYYY-MM-DD. 모르면 null. */
  date: string | null;
  /** 매장 현지 시각 HH:mm. 모르면 null. */
  time: string | null;
  durationMin: number | null;
  menuId: string | null;
}

export type EditedField = "customer" | "date" | "time" | "duration" | "menu";
export type AcceptanceOutcome = { outcome: "as_is" | "edited"; editedFields: EditedField[] };

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * seen은 원장이 수락 직전에 본 판의 값, final은 저장된 값이다.
 * 처음 제안(1판)과 견준 고친 칸(ST-M12-25)은 seen 자리에 1판 값을 넣어 같은 함수로 낸다.
 * 값이 있던 칸이 바뀌거나 비워지면 고침이다. 빈 칸을 채우거나 비운 채 둔 것은 고침이 아니다(D-94).
 */
export function classifyAcceptance(seen: CardFields, final: CardFields): AcceptanceOutcome {
  for (const fields of [seen, final]) {
    if (fields.date !== null && !DATE.test(fields.date)) throw new RangeError("date must be YYYY-MM-DD");
    if (fields.time !== null && !TIME.test(fields.time)) throw new RangeError("time must be HH:mm");
  }
  const editedFields: EditedField[] = [];
  if (customerEdited(seen.customer, final.customer)) editedFields.push("customer");
  if (seen.date !== null && seen.date !== final.date) editedFields.push("date");
  if (seen.time !== null && seen.time !== final.time) editedFields.push("time");
  if (seen.durationMin !== null && seen.durationMin !== final.durationMin) editedFields.push("duration");
  if (seen.menuId !== null && seen.menuId !== final.menuId) editedFields.push("menu");
  return { outcome: editedFields.length === 0 ? "as_is" : "edited", editedFields };
}

function customerEdited(seen: CardCustomer, final: CardCustomer): boolean {
  if (seen === null) return false;
  if (seen.kind === "candidate") {
    // ASSUMPTION(E4): 정본에 이 경우가 없다. 후보를 그대로 새 고객으로 만든 수락만 그대로이고,
    // 다른 기존 고객으로 바꿔 붙인 수락은 "값이 있던 칸을 바꿈"(M12-R1)으로 보고 고침으로 센다. PM 확인 후보.
    return final !== null && final.kind === "customer" && final.createdFromCandidate !== true;
  }
  return final === null || final.kind !== "customer" || final.customerId !== seen.customerId;
}

/** 저장된 UTC 시각을 매장 현지 날짜·시각으로 나눈다(규칙 7: 표시·집계는 매장 시간대). */
export function toLocalParts(at: Date, timeZone: string): { date: string; time: string } {
  if (!Number.isFinite(at.getTime())) throw new RangeError("a valid time is required");
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
