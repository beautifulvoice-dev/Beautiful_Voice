import type { PoolClient } from 'pg';
import { ROOT_CARD_OF_SENDER, latestTraceEvent, recordActionLog, recordAfter } from '../common/action-log';

/** 매장 쓰기 잠금 안에서 호출한다. 예약 행보다 미승인(대기·치우는 중) 카드 행을 먼저 잠근다. */
export async function lockPendingCompletion(client: PoolClient, shopId: string, appointmentId: string): Promise<string | undefined> {
  const { rows: [card] } = await client.query<{ id: string }>(
    `SELECT id FROM crm.action_cards
      WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'completion_cycle' AND status IN ('pending', 'dismissing')
      FOR UPDATE`,
    [shopId, appointmentId],
  );
  return card?.id;
}

export async function dismissPendingCompletion(
  client: PoolClient, shopId: string, cardId: string, reason: 'rescheduled' | 'status_changed',
): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE crm.action_cards
        SET status = 'dismissed', dismiss_reason = $3, resolved_at = clock_timestamp(), undo_until = NULL
      WHERE shop_id = $1 AND id = $2 AND kind = 'completion_cycle'
        AND (status = 'pending' OR (status = 'dismissing' AND undo_until >= clock_timestamp()))`,
    [shopId, cardId, reason],
  );
  if (rowCount) {
    const cause = await latestTraceEvent(client, shopId, cardId, ['completion_promotion']);
    await recordActionLog(client, shopId, cardId, { eventType: 'completion_promotion', resultCode: reason }, cause);
  }
}

/**
 * 관리 완료 이탈 정정(rev.3.1 §5.3 1~3단계, QA#6·7). setStatus가 완료 → 예정·취소·노쇼로 바꾼 같은 트랜잭션에서 부른다.
 * - 이 회차의 승인 완료 카드를 dismissed(reverted)로 바꾸고 회차를 하나 올린다. 같은 스냅샷이면 자동 승격이 다시 뜨지 않는다(§5.1-2).
 * - 그 예약의 대기 보완 카드([빈칸 채우기]·[다시 보내기]·병합 선택)를 무효로 한다.
 * - 대기·재시도 대기(queued, 미접수 뒤 claimed_at 유지 포함) 사후 문자를 취소한다. 공급자에 나간 sending·sent·unknown만 그대로 둔다. 이미 나가는 중·나간 문자는 그대로 두고 경고로 알린다.
 * - 연결된 차감은 지우지 않는다(차감취소는 S4 이월). 남아 있으면 경고로 알린다.
 */
export async function revertCompletedCycle(
  client: PoolClient, shopId: string, appointmentId: string,
): Promise<{ code: 'LINKED_DEDUCTION_REMAINS' | 'POST_VISIT_ALREADY_SENT'; relatedIds: string[] }[]> {
  const { rows: reverted } = await client.query<{ id: string }>(`
    UPDATE crm.action_cards c SET status = 'dismissed', dismiss_reason = 'reverted'
      FROM crm.appointment_m1 a
     WHERE c.shop_id = $1 AND c.appointment_id = $2 AND a.shop_id = c.shop_id AND a.id = c.appointment_id
       AND c.kind = 'completion_cycle' AND c.status = 'resolved' AND c.cycle_seq = a.cycle_seq
    RETURNING c.id`, [shopId, appointmentId]);
  // BEA-218: 되돌리기와 그로 인한 카드 무효·문자 취소를 원래 완료 카드의 trace에 이어서 남긴다.
  for (const { id } of reverted) {
    await recordAfter(client, shopId, id, { eventType: 'completion_revert', resultCode: 'reverted' }, ['completion_approval']);
  }
  const { rows: dismissed } = await client.query<{ trace: string | null }>(`
    UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'reverted', resolved_at = clock_timestamp()
     WHERE shop_id = $1 AND appointment_id = $2 AND kind IN ('sms_follow_up', 'choice') AND status = 'pending'
    RETURNING source_action_card_id AS trace`, [shopId, appointmentId]);
  for (const { trace } of dismissed) {
    if (trace) await recordAfter(client, shopId, trace, { eventType: 'follow_up_card', resultCode: 'dismissed' }, ['completion_revert']);
  }
  const { rows: cancelled } = await client.query<{ trace: string | null }>(`
    WITH cancelled AS (
      UPDATE crm.sms_messages SET status = 'cancelled', cancel_reason = 'appointment_reverted'
       WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'post_visit_approved' AND status = 'queued'
      RETURNING id, action_card_id, created_at)
    SELECT ${ROOT_CARD_OF_SENDER} AS trace
      FROM cancelled m JOIN crm.action_cards sender ON sender.shop_id = $1 AND sender.id = m.action_card_id
     ORDER BY m.created_at, m.id`,
  [shopId, appointmentId]);
  for (const { trace } of cancelled) {
    if (trace) {
      await recordAfter(client, shopId, trace, { eventType: 'post_visit_cancel', resultCode: 'appointment_reverted' }, ['completion_revert']);
    }
  }
  await client.query('UPDATE crm.appointment_m1 SET cycle_seq = cycle_seq + 1 WHERE shop_id = $1 AND id = $2', [shopId, appointmentId]);

  const warnings: { code: 'LINKED_DEDUCTION_REMAINS' | 'POST_VISIT_ALREADY_SENT'; relatedIds: string[] }[] = [];
  // 순차감(Σ deduct − Σ deduct_cancel, 소프트 삭제 제외)이 단위별로 남아 있으면 그 차감 거래들을 알려 준다(§5.3-2·4).
  const { rows: debits } = await client.query<{ id: string }>(`
    SELECT e.id FROM crm.wallet_entry e
     WHERE e.shop_id = $1 AND e.appointment_id = $2 AND e.label = 'deduct' AND e.deleted_at IS NULL
       AND (SELECT sum(n.signed_delta) FROM crm.wallet_entry n
             WHERE n.shop_id = e.shop_id AND n.appointment_id = e.appointment_id AND n.unit_type = e.unit_type
               AND n.pass_id IS NOT DISTINCT FROM e.pass_id AND n.label IN ('deduct', 'deduct_cancel') AND n.deleted_at IS NULL) < 0
     ORDER BY e.created_at, e.id`, [shopId, appointmentId]);
  if (debits.length > 0) warnings.push({ code: 'LINKED_DEDUCTION_REMAINS', relatedIds: debits.map(({ id }) => id) });
  const { rows: sent } = await client.query<{ id: string }>(`
    SELECT id FROM crm.sms_messages
     WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'post_visit_approved'
       AND status IN ('sending', 'sent', 'unknown')
     ORDER BY created_at, id`, [shopId, appointmentId]);
  if (sent.length > 0) warnings.push({ code: 'POST_VISIT_ALREADY_SENT', relatedIds: sent.map(({ id }) => id) });
  return warnings;
}
