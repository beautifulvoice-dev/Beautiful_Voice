// A6 변경·취소의 대상 예약 찾기 — 모델이 낸 target 단서(날짜·시각)로 그 손님의 앞으로 예약 중 하나를 고른다.
// 모델은 예약 ID를 모른다. 대상은 서버가 정하고, 하나로 정해질 때만 변경·취소 카드가 된다(B3, M5-R1 표).
// 여럿·없음의 카드 처리는 PM 질문(BVphaseweb #81·#82) 답 대기라 여기서는 결과만 나눈다.
import { toLocalParts } from "./card-acceptance.ts";

export interface TargetHint {
  /** 매장 현지 날짜 YYYY-MM-DD. 모르면 null. */
  date: string | null;
  /** 매장 현지 시각 HH:mm. 모르면 null. */
  time: string | null;
}

export interface CustomerAppointment {
  id: string;
  version: number;
  startAt: Date;
  status: string;
}

/** 후보 목록에 담는 최대 개수(Q1 A안의 "최대 5개"). */
export const MAX_TARGET_CANDIDATES = 5;

export type TargetMatch<T extends CustomerAppointment> =
  | { kind: "one"; appointment: T }
  /** total은 잘리기 전 개수. 5개를 넘으면 화면이 "그 밖에 N건"을 보일 수 있다. */
  | { kind: "many"; candidates: T[]; total: number }
  | { kind: "none" };

/**
 * 그 손님의 예약 목록(같은 매장, 호출부가 손님으로 거른 것)에서 대상을 찾는다.
 * - 앞으로 예약만 본다: `scheduled`이고 지금 이후 시작. 지난·취소·되돌린 예약은 대상이 아니다(G1).
 * - 단서가 있으면 맞는 것만 남긴다. 맞는 게 없으면 다른 예약으로 넘겨짚지 않고 none이다.
 * - 단서가 없으면 앞으로 예약 전부가 후보다.
 */
export function matchTargetAppointment<T extends CustomerAppointment>(
  appointments: readonly T[], hint: TargetHint, now: Date, timeZone: string,
): TargetMatch<T> {
  const matches = appointments
    .filter((a) => a.status === "scheduled" && a.startAt.getTime() > now.getTime())
    .filter((a) => {
      const local = toLocalParts(a.startAt, timeZone);
      return (hint.date === null || local.date === hint.date) && (hint.time === null || local.time === hint.time);
    })
    // 같은 시각 예약(담당자 둘)도 순서가 늘 같도록 id로 한 번 더 정렬한다.
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (matches.length === 0) return { kind: "none" };
  if (matches.length === 1) return { kind: "one", appointment: matches[0] };
  return { kind: "many", candidates: matches.slice(0, MAX_TARGET_CANDIDATES), total: matches.length };
}
