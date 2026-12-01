import type { PoolClient } from 'pg';

type ActionEvent =
  | { eventType: 'pre_visit_dispatch' | 'post_visit_dispatch'; resultCode: 'provider_halt' | 'quiet_hours' | 'rate_limited' | 'template_invalid' | 'accepted' | 'failed' | 'unknown' | 'retry_scheduled' }
  | { eventType: 'completion_promotion'; resultCode: 'skipped' | 'overdue' }
  | { eventType: 'completion_approval'; resultCode: 'approved' | 'target_changed' };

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
