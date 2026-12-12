import type { BookingWarning } from '@bv/contracts';
import type { PoolClient } from 'pg';

export interface RevertSmsRow { message_id: string; outcome: 'cancelled' | 'already_sent' }

/**
 * 24시간 되돌리기의 문자 정리(설계 24 §7 J2, M6-R25·M7-R15·H0-18). setStatus가 예약을 voided로 바꾼 뒤
 * 같은 트랜잭션·매장 쓰기 잠금 안에서 부른다. 안 나간 확정·변경·사전 안내 문자는 DB 함수(065)가 취소하고,
 * 이미 나갔거나 나가는 중인 문자는 그대로 두고 경고로 알린다.
 * shortcut: D-143의 취소 문자 카드(CANCEL_SMS_CARD_CREATED)는 카드 종류가 아직 없어 만들지 않는다.
 * 그 전까지 나간 문자는 BOOKING_SMS_ALREADY_SENT로만 알리고 새 문자는 보내지 않는다(Tier 3, 원장이 직접 알림).
 */
export async function settleBookingSmsOnRevert(client: PoolClient, shopId: string, appointmentId: string): Promise<BookingWarning[]> {
  const { rows } = await client.query<RevertSmsRow>(
    'SELECT message_id, outcome FROM crm.settle_booking_sms_on_revert($1, $2)', [shopId, appointmentId]);
  return revertSmsWarnings(rows);
}

/** 취소한 것 → BOOKING_SMS_CANCELLED, 나간 것 → BOOKING_SMS_ALREADY_SENT. 해당 없는 코드는 빼고 이 순서로. */
export function revertSmsWarnings(rows: readonly RevertSmsRow[]): BookingWarning[] {
  const ids = (outcome: RevertSmsRow['outcome']) => rows.filter((r) => r.outcome === outcome).map((r) => r.message_id);
  const warnings: BookingWarning[] = [];
  const cancelled = ids('cancelled');
  const sent = ids('already_sent');
  if (cancelled.length) warnings.push({ code: 'BOOKING_SMS_CANCELLED', relatedIds: cancelled });
  if (sent.length) warnings.push({ code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: sent });
  return warnings;
}
