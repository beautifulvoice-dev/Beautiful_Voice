import { normalizePhone } from '@bv/customers';
import { renderSmsTemplate, type SmsTemplateValues } from '@bv/sms';
import type { PoolClient } from 'pg';
import { lockShopWrites } from '../common/shop-lock';
import { planPreVisit } from './pre-visit-schedule';

const RESCHEDULABLE = "'scheduled', 'skipped_last_minute', 'cancelled', 'blocked_missing_vars'";

interface PreVisitSnapshot {
  appointmentId: string;
  customerId: string;
  appointmentStatus: string;
  recipientPhone: string | null;
  smsOptOut: boolean;
  template: string | null;
  values: SmsTemplateValues;
  startAt: Date;
  timezone: string;
  now: Date;
  leadHours?: number;
  aiAppliedAt?: Date;
  customerResync?: boolean;
}

/** Refresh a persisted appointment after its create, edit, or status change. */
export async function syncAppointmentPreVisitQueue(
  client: PoolClient, shopId: string, appointmentId: string, customerResync = false,
): Promise<void> {
  const { rows: [row] } = await client.query<{
    customer_id: string;
    status: string;
    phone: string | null;
    sms_opt_out: boolean;
    active: boolean;
    start_at: Date;
    timezone: string;
    lead_hours: number;
    now: Date;
    template: string | null;
    customer_name: string;
    shop_name: string;
    shop_location: string | null;
    menu_name: string | null;
    pass_name: string | null;
    wallet_balance: string;
    remaining_sessions: string | null;
  }>(
    `SELECT a.customer_id, a.status, c.phone, c.sms_opt_out, c.active, a.start_at, s.timezone,
            coalesce(settings.pre_visit_hours, 24) AS lead_hours, clock_timestamp() AS now,
            template.body AS template, c.name AS customer_name, s.name AS shop_name,
            concat_ws(' ', nullif(btrim(settings.location_text), ''),
              nullif(btrim(settings.naver_place_url), '')) AS shop_location,
            a.menu_name_snapshot AS menu_name, pass.name AS pass_name,
            (SELECT coalesce(sum(e.signed_delta), 0)::bigint FROM crm.wallet_entry e
              WHERE e.shop_id = a.shop_id AND e.customer_id = a.customer_id
                AND e.unit_type = 'amount' AND e.deleted_at IS NULL) AS wallet_balance,
            CASE WHEN pass.id IS NOT NULL THEN
              (SELECT coalesce(sum(e.signed_delta), 0)::bigint FROM crm.wallet_entry e
                WHERE e.shop_id = a.shop_id AND e.customer_id = a.customer_id
                  AND e.pass_id = pass.id AND e.deleted_at IS NULL)
            END AS remaining_sessions
       FROM crm.appointment_m1 a
       JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
       JOIN crm.shop s ON s.id = a.shop_id
       LEFT JOIN crm.shop_settings settings ON settings.shop_id = a.shop_id
       LEFT JOIN crm.sms_templates template ON template.shop_id = a.shop_id AND template.template_key = 'pre_visit'
       LEFT JOIN crm.customer_pass pass ON pass.shop_id = a.shop_id AND pass.customer_id = a.customer_id
         AND pass.is_active AND pass.is_primary
      WHERE a.shop_id = $1 AND a.id = $2`,
    [shopId, appointmentId],
  );
  if (!row) return;
  await syncPreVisitQueue(client, shopId, {
    appointmentId,
    customerId: row.customer_id,
    appointmentStatus: row.status,
    recipientPhone: row.phone,
    smsOptOut: row.sms_opt_out || !row.active,
    template: row.template,
    startAt: row.start_at,
    timezone: row.timezone,
    now: row.now,
    leadHours: row.lead_hours,
    customerResync,
    values: {
      customerName: row.customer_name,
      shopName: row.shop_name,
      shopLocation: row.shop_location,
      menuName: row.menu_name,
      passName: row.pass_name,
      walletBalance: Number(row.wallet_balance),
      remainingSessions: row.remaining_sessions === null ? null : Number(row.remaining_sessions),
    },
  });
}

/** Call in the shop write transaction, with a snapshot read after its shop lock. */
export async function syncPreVisitQueue(client: PoolClient, shopId: string, snapshot: PreVisitSnapshot): Promise<void> {
  await lockShopWrites(client, shopId);
  const key = `pre_visit_${snapshot.appointmentId}`;
  const recipient = snapshot.recipientPhone && normalizePhone(snapshot.recipientPhone);
  if (snapshot.appointmentStatus !== 'scheduled' || snapshot.smsOptOut || !recipient || !recipient.ok || recipient.kind !== 'mobile') {
    await client.query(
      `UPDATE crm.sms_messages SET status = 'cancelled'
        WHERE shop_id = $1 AND operation_key = $2 AND kind = 'pre_visit_auto'
          AND status IN ('scheduled', 'blocked_missing_vars')`, [shopId, key],
    );
    return;
  }
  const planned = await planPreVisit(client, snapshot);
  const rendered = snapshot.template && planned.status === 'scheduled'
    ? renderSmsTemplate('pre_visit', snapshot.template, { ...snapshot.values, appointmentStart: snapshot.startAt })
    : null;
  const message = rendered && rendered.ok ? rendered.value : null;
  const status = planned.status === 'scheduled' && !message ? 'blocked_missing_vars' : planned.status;

  // A sent or in-flight message is immutable. An UPDATE must stay scoped to the
  // pending reminder; the approval outbox and its stored message are untouched.
  await client.query(
    `WITH rescheduled AS (
       UPDATE crm.sms_messages SET
         customer_id = $2, status = $5, cancel_reason = NULL, scheduled_at = $6, appointment_start_at = $7,
         quiet_hour_adjusted = $8, recipient_phone = $9, rendered_body = $10,
         byte_length = $11, message_type = $12, lms_title = $13
       WHERE shop_id = $1 AND operation_key = $4 AND kind = 'pre_visit_auto' AND status IN (${RESCHEDULABLE})
         AND (NOT $14::boolean OR status <> 'cancelled' OR cancel_reason IN ('sms_opt_out', 'phone_changed'))
         AND (quota_reserved_at IS NULL OR recipient_phone = $9)
       RETURNING id
     )
     INSERT INTO crm.sms_messages
       (shop_id, customer_id, appointment_id, operation_key, kind, status, scheduled_at, appointment_start_at,
        quiet_hour_adjusted, recipient_phone, rendered_body, byte_length, message_type, lms_title)
     SELECT $1,$2,$3,$4,'pre_visit_auto',$5,$6,$7,$8,$9,$10,$11,$12,$13
      WHERE NOT EXISTS (SELECT 1 FROM rescheduled)
     ON CONFLICT (shop_id, operation_key) DO NOTHING`,
    [shopId, snapshot.customerId, snapshot.appointmentId, key, status, planned.scheduledAt, snapshot.startAt,
      planned.quietHourAdjusted, recipient.phone, message?.body ?? null, message?.byteLength ?? null,
      message?.messageType ?? null, message?.messageType === 'LMS' ? message.title : null, snapshot.customerResync ?? false],
  );
}
