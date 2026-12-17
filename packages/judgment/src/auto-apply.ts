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
  now: Date;
}

export type AutoApplyBlocker =
  | 'switch_off' | 'not_call' | 'not_single_booking' | 'not_agreed' | 'change_request'
  | 'time_check' | 'no_start' | 'not_future' | 'menu_check' | 'customer_not_matched';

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
  return blockers.length === 0 ? { ok: true, registration: registration! } : { ok: false, blockers };
}
