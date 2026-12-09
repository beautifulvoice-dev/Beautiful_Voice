import type { DeductCancelWarning } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { ROOT_CARD_OF_SENDER, recordAfter } from '../common/action-log';

/**
 * 차감취소 뒤 그 예약·회차의 사후 문자를 정리한다(설계 18 A11~A15, 카본 12/06 결정 10). cancelDeduction과 같은 트랜잭션에서 부른다.
 * - 보내기 전(queued, 밤 규칙으로 미룬 것 포함) 사후 문자 → cancelled(deduction_cancelled)
 * - 대기 보완 카드([빈칸 채우기]·[다시 보내기]) → dismissed(deduction_cancelled). 저장된 차감 값으로 나중에 문자가 나가지 않게
 * - 이미 나갔거나 나가는 중인 문자는 그대로 두고 경고로만 알린다. sent는 통신사 접수(손님 수신 확인은 아님), sending·unknown은 발송 여부를 모름.
 * 회차는 문자를 등록한 카드(완료 카드 또는 보완 카드)의 cycle_seq로 고른다 — 재발송 문자는 키가 달라도 같은 회차다.
 * shortcut: appointment-card.ts(완료 되돌리기)의 문자 취소와 거의 같은 쿼리다. sms/ 공용 함수로 합치는 것은 12/14 뒤.
 */
export async function cancelPostVisitForCycle(
  client: PoolClient, shopId: string, appointmentId: string, cycleSeq: number,
): Promise<DeductCancelWarning[]> {
  const { rows: [card] } = await client.query<{ id: string }>(
    `SELECT id FROM crm.action_cards WHERE shop_id = $1 AND appointment_id = $2 AND cycle_seq = $3 AND kind = 'completion_cycle'`,
    [shopId, appointmentId, cycleSeq]);
  if (card) await recordAfter(client, shopId, card.id, { eventType: 'deduct_cancel', resultCode: 'cancelled' }, ['completion_approval']);

  const { rows: cancelled } = await client.query<{ id: string; trace: string | null }>(`
    WITH cancelled AS (
      UPDATE crm.sms_messages m SET status = 'cancelled', cancel_reason = 'deduction_cancelled'
        FROM crm.action_cards sender
       WHERE m.shop_id = $1 AND m.appointment_id = $2 AND m.kind = 'post_visit_approved' AND m.status = 'queued'
         AND sender.shop_id = m.shop_id AND sender.id = m.action_card_id AND sender.cycle_seq = $3
      RETURNING m.id, m.created_at, ${ROOT_CARD_OF_SENDER} AS trace)
    SELECT id, trace FROM cancelled ORDER BY created_at, id`, [shopId, appointmentId, cycleSeq]);
  for (const { trace } of cancelled) {
    if (trace) await recordAfter(client, shopId, trace, { eventType: 'post_visit_cancel', resultCode: 'deduction_cancelled' }, ['deduct_cancel']);
  }

  const { rows: dismissed } = await client.query<{ id: string; trace: string | null }>(`
    UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'deduction_cancelled', resolved_at = clock_timestamp()
     WHERE shop_id = $1 AND appointment_id = $2 AND cycle_seq = $3 AND kind = 'sms_follow_up' AND status = 'pending'
    RETURNING id, source_action_card_id AS trace`, [shopId, appointmentId, cycleSeq]);
  for (const { trace } of dismissed) {
    if (trace) await recordAfter(client, shopId, trace, { eventType: 'follow_up_card', resultCode: 'dismissed' }, ['deduct_cancel']);
  }

  // 취소한 뒤에 읽는다: 발송기가 잡고 있던 행은 위 UPDATE가 기다린 뒤 sending이 되어 여기서 잡힌다.
  const { rows: sent } = await client.query<{ id: string; status: string }>(`
    SELECT m.id, m.status FROM crm.sms_messages m
      JOIN crm.action_cards sender ON sender.shop_id = m.shop_id AND sender.id = m.action_card_id
     WHERE m.shop_id = $1 AND m.appointment_id = $2 AND m.kind = 'post_visit_approved' AND sender.cycle_seq = $3
       AND m.status IN ('sending', 'sent', 'unknown')
     ORDER BY m.created_at, m.id`, [shopId, appointmentId, cycleSeq]);

  const warnings: DeductCancelWarning[] = [];
  if (cancelled.length > 0) warnings.push({ code: 'POST_VISIT_CANCELLED', relatedIds: cancelled.map(({ id }) => id) });
  if (dismissed.length > 0) warnings.push({ code: 'POST_VISIT_FOLLOW_UP_DISMISSED', relatedIds: dismissed.map(({ id }) => id) });
  const accepted = sent.filter(({ status }) => status === 'sent').map(({ id }) => id);
  const unconfirmed = sent.filter(({ status }) => status !== 'sent').map(({ id }) => id);
  if (accepted.length > 0) warnings.push({ code: 'POST_VISIT_ALREADY_SENT', relatedIds: accepted });
  if (unconfirmed.length > 0) warnings.push({ code: 'POST_VISIT_SEND_UNCONFIRMED', relatedIds: unconfirmed });
  return warnings;
}

/**
 * 완료 카드 차감을 고치거나 지웠을 때(D-138): 이미 나간 사후 문자(sent)를 경고로 알린다 — 문자의 잔액·횟수 안내와 달라진다.
 * Q3(BVphaseweb#93) 답 대기: 아직 안 나간 문자(queued)·발송 중(sending·unknown)·대기 보완 카드는 건드리지 않고 알리지도 않는다.
 * 답이 오면 여기서 처리한다(취소·그대로·다시 만들기 중 하나).
 */
export async function postVisitAlreadySent(
  client: PoolClient, shopId: string, appointmentId: string, cycleSeq: number,
): Promise<DeductCancelWarning[]> {
  const { rows } = await client.query<{ id: string }>(`
    SELECT m.id FROM crm.sms_messages m
      JOIN crm.action_cards sender ON sender.shop_id = m.shop_id AND sender.id = m.action_card_id
     WHERE m.shop_id = $1 AND m.appointment_id = $2 AND m.kind = 'post_visit_approved' AND sender.cycle_seq = $3 AND m.status = 'sent'
     ORDER BY m.created_at, m.id`, [shopId, appointmentId, cycleSeq]);
  return rows.length > 0 ? [{ code: 'POST_VISIT_ALREADY_SENT', relatedIds: rows.map(({ id }) => id) }] : [];
}
