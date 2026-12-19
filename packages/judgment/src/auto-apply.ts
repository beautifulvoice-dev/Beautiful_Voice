// M11 통화 합의 바로 반영 — 통화로 날짜·시각을 확정한 새 예약을 카드 없이 캘린더에 넣어도 되는지(ADR-0002 Tier 1, #297 4절, 067).
// 조건을 하나라도 못 채우면 지금처럼 등록 카드다. 이 함수는 DB 없이 볼 수 있는 조건만 본다.
// 영업시간·쉬는 날·겹침·담당자 필수는 서버가 매장 쓰기 잠금 안에서 손 입력과 같은 판정으로 본다(card-writer).
import type { CardOp } from './routing.ts';

type Registration = Extract<CardOp, { op: 'create_registration' }>;

export interface AutoApplyInput {
  /** 매장 설정 call_agreed_auto_apply(기본 꺼짐). */
  switchOn: boolean;
  channel: string;
  /** 이 연락에서 나온 카드 일. 바로 반영은 새 예약 하나뿐일 때만(통화 한 건에 자동 등록 하나, 067). */
  ops: readonly CardOp[];
  /** 모델이 읽은 합의 단계(그 등록 일의 actionKey로 찾은 값). */
  agreement: 'requested' | 'proposed' | 'agreed' | 'declined' | null;
  /** 이 번호로 찾은 활성 고객 수. 정확히 한 명이어야 한다(이름만 같은 것은 안 됨). */
  phoneCustomers: number;
  /** 통화가 끝난 시각(occurred_at + duration_ms). 판정이 늦었는지 본다. */
  callEndedAt: Date;
  /** 통화가 일어났다는 시각(앱 시계)과 서버가 받은 시각. 앱 시계가 서버보다 빠른지 본다. */
  occurredAt: Date;
  receivedAt: Date;
  /** 받아쓰기 신뢰도(0~1, inbound_contact.transcript_confidence). 공급자가 주지 않으면 null — 파일럿처럼 구조 조건만으로 판단한다(#187 C). 숫자를 주는 공급자면 0.9 미만은 카드. */
  transcriptConfidence: number | null;
  now: Date;
}

/**
 * ADR-0002(2026-11-26 개정): 지연·시계 미동기화면 Tier 1도 확인 카드로(#327 리뷰).
 * ASSUMPTION: 통화가 끝나고 15분 안에 판정한 것만 바로 반영한다. 받아쓰기·판정 재시도·앱 오프라인 업로드로 늦으면 그 사이 바뀐 사정을 못 본다.
 * ASSUMPTION: 앱이 적은 통화 시각이 서버가 받은 시각보다 2분 넘게 뒤면 앱 시계가 빠른 것으로 본다. 두 값은 PM 확인 대상.
 */
export const AUTO_APPLY_MAX_DELAY_MS = 15 * 60_000;
export const AUTO_APPLY_MAX_CLOCK_SKEW_MS = 2 * 60_000;
/**
 * ADR-0002: 음성 인식 신뢰도가 기준 미만이거나 없으면 확인 카드로(#327 리뷰, 정본 ST-M13-29).
 * ASSUMPTION: 기준 0.9. 정본·ADR에 숫자가 없어 PM 확인 대상. 지금 받아쓰기 공급자(#346, chat completions)는 신뢰도를 주지 않으므로
 * 공급자가 신뢰도를 줄 때까지 통화 건은 늘 카드다.
 */
export const AUTO_APPLY_MIN_TRANSCRIPT_CONFIDENCE = 0.9;

export type AutoApplyBlocker =
  | 'switch_off' | 'not_call' | 'not_single_booking' | 'not_agreed' | 'change_request'
  | 'time_check' | 'no_start' | 'not_future' | 'menu_check' | 'customer_not_matched' | 'delayed' | 'clock_skew' | 'low_confidence';

export type AutoApplyDecision = { ok: true; registration: Registration } | { ok: false; blockers: AutoApplyBlocker[] };

export function decideAutoApply(input: AutoApplyInput): AutoApplyDecision {
  const registrations = input.ops.filter((op): op is Registration => op.op === 'create_registration');
  // 앞선 문의 카드 대체는 함께 와도 된다(문의 뒤 예약이 정해짐). 그 밖의 일이 섞이면 원장이 카드로 본다.
  const others = input.ops.filter((op) => op.op !== 'create_registration' && op.op !== 'supersede_inquiry');
  const registration = registrations.length === 1 && others.length === 0 ? registrations[0]! : null;
  const blockers: AutoApplyBlocker[] = [];
  if (!input.switchOn) blockers.push('switch_off');
  if (input.channel !== 'call') blockers.push('not_call');
  if (registration === null) blockers.push('not_single_booking');
  if (input.agreement !== 'agreed') blockers.push('not_agreed');
  if (registration?.changeRequest) blockers.push('change_request');
  if (registration && registration.timeCheck !== null) blockers.push('time_check');
  if (registration && registration.startAt === null && registration.timeCheck === null) blockers.push('no_start');
  if (registration?.startAt && registration.startAt.getTime() <= input.now.getTime()) blockers.push('not_future');
  if (registration && (registration.menuCheck || (registration.menuId === null && registration.menuText !== null))) blockers.push('menu_check');
  if (input.phoneCustomers !== 1) blockers.push('customer_not_matched');
  if (input.now.getTime() - input.callEndedAt.getTime() > AUTO_APPLY_MAX_DELAY_MS) blockers.push('delayed');
  if (input.occurredAt.getTime() - input.receivedAt.getTime() > AUTO_APPLY_MAX_CLOCK_SKEW_MS) blockers.push('clock_skew');
  if (input.transcriptConfidence !== null && !(input.transcriptConfidence >= AUTO_APPLY_MIN_TRANSCRIPT_CONFIDENCE)) blockers.push('low_confidence');
  return blockers.length === 0 ? { ok: true, registration: registration! } : { ok: false, blockers };
}
