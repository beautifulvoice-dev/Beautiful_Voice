import type { PoolClient } from 'pg';

type ActionEvent =
  | { eventType: 'pre_visit_dispatch' | 'post_visit_dispatch'; resultCode: 'provider_halt' | 'quiet_hours' | 'rate_limited' | 'template_invalid' | 'accepted' | 'failed' | 'unknown' | 'retry_scheduled' }
  | { eventType: 'completion_promotion'; resultCode: 'skipped' | 'overdue' | 'created' | 'reopened' | 'rescheduled' | 'status_changed' }
  | { eventType: 'post_visit_queue'; resultCode: 'queued' | 'already_queued' | 'needs_input' | 'skipped' }
  | { eventType: 'completion_approval'; resultCode: 'approved' | 'target_changed' }
  | { eventType: 'completion_revert'; resultCode: 'reverted' }
  | { eventType: 'deduct_cancel'; resultCode: 'cancelled' }
  | { eventType: 'post_visit_cancel'; resultCode: 'phone_changed' | 'sms_opt_out' | 'appointment_reverted' | 'deduction_cancelled' }
  | { eventType: 'follow_up_card'; resultCode: 'created' | 'dismissed' };

/** Use the caller's shop-scoped transaction so the event rolls back with its action. */
export async function recordActionLog(
  client: PoolClient,
  shopId: string,
  traceId: string,
  { eventType, resultCode }: ActionEvent,
  causationId: string | null = null,
): Promise<string> {
  const { rows: [inserted] } = await client.query<{ id: string }>(`
    INSERT INTO crm.action_logs (shop_id, trace_id, causation_id, event_type, result_code)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING id`, [shopId, traceId, causationId, eventType, resultCode]);
  return inserted!.id;
}

export async function latestTraceEvent(
  client: PoolClient, shopId: string, traceId: string, eventTypes: ActionEvent['eventType'][],
): Promise<string | null> {
  const { rows: [row] } = await client.query<{ id: string }>(`
    SELECT id FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2 AND event_type = ANY($3::text[])
    ORDER BY recorded_at DESC, id DESC LIMIT 1`, [shopId, traceId, eventTypes]);
  return row?.id ?? null;
}

/** 승인 사후 문자·보완 카드는 원래 완료 카드(completion_cycle)의 trace에 붙는다. 보낸 카드가 보완 카드면 그 원래 카드. */
export const ROOT_CARD_OF_SENDER = "CASE WHEN sender.kind = 'completion_cycle' THEN sender.id ELSE sender.source_action_card_id END";

/** 같은 trace의 바로 앞 사건(causation)을 찾아 이어서 남긴다. */
export async function recordAfter(
  client: PoolClient, shopId: string, traceId: string, event: ActionEvent, after: ActionEvent['eventType'][],
): Promise<string> {
  return recordActionLog(client, shopId, traceId, event, await latestTraceEvent(client, shopId, traceId, after));
}
