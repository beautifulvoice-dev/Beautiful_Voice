import type { ConfirmationSmsPlan, NaverFollowUpCard } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { planBookingConfirmation } from '../sms/booking-confirmation';

// 네이버 후속 조치 카드(follow_up, 058 종류). 이유는 "네이버에서 시각을 맞춰 주세요"(D-186)와 "네이버 반영 실패"(D-178·D-179).
// - 만들기: 원장이 네이버 요청 카드의 시각을 고쳐 수락했거나 실행기가 없는 매장에서 수락한 트랜잭션에서 한 장(확정 문자는 보류),
//   또는 실행기의 요청 확정이 실패·막힘으로 끝났을 때 작업마다 한 장(naver-confirm.ts flagFailedConfirmations).
// - [네이버에서 확정했어요](POST /accept): 그때 번호·수신 거부·예약 시각을 다시 판정해 확정 문자를 잡는다(D-178과 같음).
// - [치우기](POST /dismiss): 다른 카드와 같은 3초 치우기. 보류 문자는 버려진다(아무것도 잡지 않는다).

export const TIME_MISMATCH = 'naver_time_mismatch';
export const APPLY_FAILED = 'naver_apply_failed';
export type NaverFollowUpReason = typeof TIME_MISMATCH | typeof APPLY_FAILED;
const SUMMARY: Record<NaverFollowUpReason, string> = {
  [TIME_MISMATCH]: '네이버에서 시각을 맞춰 주세요',
  [APPLY_FAILED]: '네이버 반영 실패 — 네이버에서 직접 확정해 주세요',
};

/** action_cards.payload. 058 검사가 summary·receivedAt을, 074 색인이 reason·sourceCardId를 본다. */
export interface NaverFollowUpPayload {
  kind: 'follow_up';
  reason: NaverFollowUpReason;
  summary: string;
  receivedAt: string;
  /** 수락한 네이버 요청 카드. */
  sourceCardId: string;
  /** 실패한 요청 확정 작업(D-178). 074 색인이 작업마다 한 장으로 본다. */
  jobId?: string;
  /** CRM에 고친 시각으로 저장한 예약(058이 follow_up의 appointment_id 칸을 막아 payload에 둔다). */
  appointmentId: string;
  /** 손님이 네이버에서 요청한 시각. */
  requestedStartAt: string;
  /** 보류한 확정 문자. 원장이 확정 문자를 끄고 수락했으면 없다(그때는 [확정했어요]에도 보내지 않는다). */
  heldConfirmation?: { omitCustomerName: boolean };
}

/**
 * 매장 쓰기 잠금 안에서 부른다. 요청 카드는 한 번만 수락되고 실패 작업은 한 번만 카드가 되므로 한 장이다
 * (074 색인: 이유 + 작업, 작업이 없으면 요청 카드).
 */
export async function createNaverFollowUpCard(client: PoolClient, shopId: string, input: {
  reason: NaverFollowUpReason; sourceCardId: string; jobId?: string; appointmentId: string; customerId: string;
  requestedStartAt: string; send: boolean; omitCustomerName: boolean;
}): Promise<void> {
  const payload: NaverFollowUpPayload = {
    kind: 'follow_up', reason: input.reason, summary: SUMMARY[input.reason], receivedAt: new Date().toISOString(),
    sourceCardId: input.sourceCardId, ...(input.jobId && { jobId: input.jobId }),
    appointmentId: input.appointmentId, requestedStartAt: input.requestedStartAt,
    ...(input.send && { heldConfirmation: { omitCustomerName: input.omitCustomerName } }),
  };
  await client.query(`
    INSERT INTO crm.action_cards (shop_id, customer_id, kind, payload, priority_rank, available_at)
    VALUES ($1, $2, 'follow_up', $3, 0, clock_timestamp())`, [shopId, input.customerId, payload]);
}

/** [네이버에서 확정했어요]. 카드를 잠근 뒤 부른다. 예약이 예정이 아니면(취소·되돌림) 409 — 카드는 치우기만 된다. */
export async function confirmHeldSms(client: PoolClient, shopId: string, payload: NaverFollowUpPayload): Promise<ConfirmationSmsPlan> {
  const { rows: [appointment] } = await client.query<{ status: string }>(
    'SELECT status FROM crm.appointment WHERE shop_id = $1 AND id = $2', [shopId, payload.appointmentId]);
  if (appointment?.status !== 'scheduled') {
    throw new ApiError(409, 'INVALID_TRANSITION', '예약이 취소됐거나 되돌려졌어요. 카드를 치워 주세요.', { reason: 'APPOINTMENT_NOT_SCHEDULED' });
  }
  // 예약당 한 통(booking_confirmed 색인·operation_key) — 다른 키로 두 번 눌러도, 그 사이 다른 길로 잡혔어도 한 통이다.
  return planBookingConfirmation(client, shopId, payload.appointmentId, {
    send: payload.heldConfirmation !== undefined, omitCustomerName: payload.heldConfirmation?.omitCustomerName === true,
  });
}

/** 홈 목록 한 장. 손님 이름·예약 시각은 목록이 지금 값으로 붙인다. */
export function toNaverFollowUpCard(row: {
  id: string; cardVersion: number; customerName: string | null; appointmentStartAt: string | null; payload: NaverFollowUpPayload;
}): NaverFollowUpCard {
  return {
    id: row.id, kind: 'follow_up', reason: row.payload.reason, status: 'pending', cardVersion: row.cardVersion,
    summary: row.payload.summary, receivedAt: row.payload.receivedAt, customer: { name: row.customerName ?? '' },
    appointment: { id: row.payload.appointmentId, startAt: row.appointmentStartAt! }, requestedStartAt: row.payload.requestedStartAt,
    smsHeld: row.payload.heldConfirmation !== undefined,
  };
}
