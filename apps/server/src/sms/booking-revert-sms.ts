import type { BookingWarning } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { createRevertSmsCard } from './booking-revert-sms-card';

export interface RevertSmsRow { message_id: string; outcome: 'cancelled' | 'already_sent' }

/**
 * 24시간 되돌리기의 문자 정리(설계 24 §7 J2, M6-R25·M7-R15·H0-18). setStatus가 예약을 voided로 바꾼 뒤
 * 같은 트랜잭션·매장 쓰기 잠금 안에서 부른다. 안 나간 확정·변경·사전 안내 문자는 DB 함수(065)가 취소한다.
 * 이미 나갔거나 나가는 중인 문자가 있으면 취소 문자 카드 한 장을 만든다(D-143, booking-revert-sms-card.ts).
 * 카드를 만들 수 없으면(예약이 이미 시작함·손님 번호 없음·원장 연락 번호 없음 등) BOOKING_SMS_ALREADY_SENT로만 알린다.
 */
export async function settleBookingSmsOnRevert(client: PoolClient, shopId: string, appointmentId: string): Promise<BookingWarning[]> {
  const { rows } = await client.query<RevertSmsRow>(
    'SELECT message_id, outcome FROM crm.settle_booking_sms_on_revert($1, $2)', [shopId, appointmentId]);
  const sent = rows.filter((r) => r.outcome === 'already_sent').map((r) => r.message_id);
  const cardId = sent.length > 0 ? await createRevertSmsCard(client, shopId, appointmentId, sent) : null;
  return revertSmsWarnings(rows, cardId);
}

/**
 * 취소한 것 → BOOKING_SMS_CANCELLED, 그다음 카드를 만들었으면 CANCEL_SMS_CARD_CREATED(카드 id),
 * 못 만들었으면 나간 것 → BOOKING_SMS_ALREADY_SENT. 해당 없는 코드는 뺀다.
 */
export function revertSmsWarnings(rows: readonly RevertSmsRow[], cardId: string | null = null): BookingWarning[] {
  const ids = (outcome: RevertSmsRow['outcome']) => rows.filter((r) => r.outcome === outcome).map((r) => r.message_id);
  const warnings: BookingWarning[] = [];
  const cancelled = ids('cancelled');
  const sent = ids('already_sent');
  if (cancelled.length) warnings.push({ code: 'BOOKING_SMS_CANCELLED', relatedIds: cancelled });
  if (cardId !== null) warnings.push({ code: 'CANCEL_SMS_CARD_CREATED', relatedIds: [cardId] });
  else if (sent.length) warnings.push({ code: 'BOOKING_SMS_ALREADY_SENT', relatedIds: sent });
  return warnings;
}
