import type { PoolClient } from 'pg';

/** Call inside the shop's completion transaction, after acquiring its write lock. */
export async function cancelPreVisit(client: PoolClient, shopId: string, appointmentId: string): Promise<void> {
  await client.query(`
    UPDATE crm.sms_messages SET status = 'cancelled', cancel_reason = 'appointment_completed'
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto'
      AND status = 'scheduled' AND claimed_at IS NULL AND quota_reserved_at IS NULL`,
  [shopId, appointmentId]);
}
