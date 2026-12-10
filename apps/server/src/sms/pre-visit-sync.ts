import { normalizePhone } from '@bv/customers';
import { renderSmsTemplate } from '@bv/sms';
import type { PoolClient } from 'pg';
import { planPreVisit } from './pre-visit-schedule';

interface ReminderInputs {
  customer_id: string;
  customer_name: string;
  phone: string | null;
  active: boolean;
  sms_opt_out: boolean;
  start_at: Date;
  status: string;
  timezone: string;
  lead_hours: number;
  shop_name: string;
  shop_location: string;
  menu_name: string | null;
  template_body: string | null;
  wallet_balance: string;
  pass_name: string | null;
  remaining_sessions: string | null;
  owner_contact_phone: string | null;
}

/** Runs under the appointment/customer write transaction and its shop lock. */
export async function syncPreVisit(
  client: PoolClient, shopId: string, appointmentId: string, aiAppliedAt: Date | null = null,
): Promise<void> {
  const input = await readReminderInputs(client, shopId, appointmentId);

  const now = new Date();
  const recipient = input?.phone ? normalizePhone(input.phone) : null;
  if (!input || input.status !== 'scheduled' || input.start_at <= now || !input.active || input.sms_opt_out ||
      !recipient?.ok || recipient.kind !== 'mobile') {
    await client.query(`
      UPDATE crm.sms_messages SET status = 'cancelled'
      WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto'
        AND status IN ('scheduled', 'blocked_missing_vars')`, [shopId, appointmentId]);
    return;
  }

  const plan = await planPreVisit(client, { startAt: input.start_at, now, timezone: input.timezone,
    leadHours: input.lead_hours, aiAppliedAt });
  const message = renderReminder(input);
  const status = plan.status === 'scheduled' && !message ? 'blocked_missing_vars' : plan.status;
  // A known-not-accepted retry is safe to cancel if its appointment/recipient changes.
  // Keep the existing retry time if it is still valid, and never reset quota or a send result.
  await client.query(`
    UPDATE crm.sms_messages SET status = 'cancelled'
    WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto' AND status = 'scheduled'
      AND quota_reserved_at IS NOT NULL
      AND (appointment_start_at <> $3 OR customer_id <> $4 OR recipient_phone <> $5)`,
  [shopId, appointmentId, input.start_at, input.customer_id, recipient.phone]);

  // A cancelled attempt keeps its claim/quota history. Its successor has its own
  // key, and later syncs reuse that key until another attempted reminder is cancelled.
  await client.query(`
    INSERT INTO crm.sms_messages AS reminder
      (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at, appointment_start_at,
       quiet_hour_adjusted, recipient_phone, rendered_body, byte_length, message_type, lms_title)
    SELECT $1,$2,$3,coalesce((
      SELECT CASE WHEN current.status = 'cancelled'
        AND (current.claimed_at IS NOT NULL OR current.quota_reserved_at IS NOT NULL)
        THEN $4::text || '_' || current.id::text ELSE current.operation_key END
      FROM crm.sms_messages AS current
      WHERE current.shop_id = $1 AND current.appointment_id = $2 AND current.kind = 'pre_visit_auto'
      ORDER BY current.created_at DESC, current.id DESC LIMIT 1
    ), $4::text),'pre_visit_auto',$5,$6,$7,$8,$9,$10,$11,$12,$13
    WHERE NOT EXISTS (
      SELECT 1 FROM crm.sms_messages AS prior
      WHERE prior.shop_id = $1 AND prior.appointment_id = $2 AND prior.kind = 'pre_visit_auto'
        AND prior.status IN ('sending', 'sent', 'unknown')
    )
    ON CONFLICT (shop_id, operation_key) DO UPDATE SET
      customer_id = excluded.customer_id, status = excluded.status, cancel_reason = NULL,
      scheduled_at = excluded.scheduled_at, appointment_start_at = excluded.appointment_start_at,
      quiet_hour_adjusted = excluded.quiet_hour_adjusted, recipient_phone = excluded.recipient_phone,
      rendered_body = excluded.rendered_body, byte_length = excluded.byte_length,
      message_type = excluded.message_type, lms_title = excluded.lms_title
    WHERE reminder.kind = 'pre_visit_auto'
      AND reminder.status IN ('scheduled', 'skipped_last_minute', 'blocked_missing_vars', 'cancelled')
      AND reminder.claimed_at IS NULL AND reminder.quota_reserved_at IS NULL`, [
    shopId, appointmentId, input.customer_id, `pre_visit_${appointmentId}`, status, plan.scheduledAt, input.start_at,
    plan.quietHourAdjusted, recipient.phone, message?.body ?? null, message?.byteLength ?? null, message?.messageType ?? null,
    message?.messageType === 'LMS' ? message.title : null,
  ]);
}

/**
 * Called after saving the pre-visit template or filling the owner contact phone (M7-R14: an empty phone
 * keeps reminders blocked), under the same shop write lock.
 */
export async function recoverPreVisitReminders(client: PoolClient, shopId: string): Promise<void> {
  const now = new Date();
  const { rows } = await client.query<{ id: string; appointment_id: string; scheduled_at: Date }>(`
    SELECT id, appointment_id, scheduled_at FROM crm.sms_messages
    WHERE shop_id = $1 AND kind = 'pre_visit_auto' AND status = 'blocked_missing_vars'
      AND appointment_start_at > $2 AND claimed_at IS NULL AND quota_reserved_at IS NULL
    ORDER BY scheduled_at, id`, [shopId, now]);
  for (const { id, appointment_id, scheduled_at } of rows) {
    const input = await readReminderInputs(client, shopId, appointment_id);
    if (!input || input.status !== 'scheduled' || !input.active || input.sms_opt_out) continue;
    const phone = input.phone ? normalizePhone(input.phone) : null;
    if (!phone?.ok || phone.kind !== 'mobile') continue;
    const message = renderReminder(input);
    if (!message) continue;
    // 보낼 때가 남았으면 그대로 둔다(밤 당김·AI 10분 늦춤 유지). 보류된 사이 지났으면 다시 잡는다(M7-R11: 당일 08:00 또는 건너뜀).
    const replan = scheduled_at > now ? null : await planPreVisit(client, {
      startAt: input.start_at, now, timezone: input.timezone, leadHours: input.lead_hours });
    await client.query(`
      UPDATE crm.sms_messages SET status = $10, scheduled_at = coalesce($11::timestamptz, scheduled_at),
        quiet_hour_adjusted = coalesce($12::boolean, quiet_hour_adjusted),
        rendered_body = $3, byte_length = $4, message_type = $5, lms_title = $6
      WHERE shop_id = $1 AND id = $2 AND status = 'blocked_missing_vars'
        AND customer_id = $7 AND appointment_start_at = $8 AND recipient_phone = $9
        AND claimed_at IS NULL AND quota_reserved_at IS NULL`,
    [shopId, id, message.body, message.byteLength, message.messageType,
      message.messageType === 'LMS' ? message.title : null, input.customer_id, input.start_at, phone.phone,
      replan?.status ?? 'scheduled', replan?.scheduledAt ?? null, replan?.quietHourAdjusted ?? null]);
  }
}

async function readReminderInputs(client: PoolClient, shopId: string, appointmentId: string): Promise<ReminderInputs | undefined> {
  const { rows: [input] } = await client.query<ReminderInputs>(`
    SELECT a.customer_id, a.start_at, a.status, a.menu_name_snapshot AS menu_name,
      c.name AS customer_name, c.phone, c.active, c.sms_opt_out, s.timezone, s.name AS shop_name,
      settings.pre_visit_hours AS lead_hours, settings.owner_contact_phone, template.body AS template_body,
      concat_ws(' ', nullif(btrim(settings.location_text), ''), nullif(btrim(settings.naver_place_url), '')) AS shop_location,
      (SELECT coalesce(sum(e.signed_delta), 0)::text FROM crm.wallet_entry e
        WHERE e.shop_id = a.shop_id AND e.customer_id = a.customer_id
          AND e.unit_type = 'amount' AND e.deleted_at IS NULL) AS wallet_balance,
      pass.name AS pass_name,
      CASE WHEN pass.id IS NOT NULL THEN (SELECT coalesce(sum(e.signed_delta), 0)::text FROM crm.wallet_entry e
        WHERE e.shop_id = a.shop_id AND e.customer_id = a.customer_id AND e.pass_id = pass.id
          AND e.unit_type = 'sessions' AND e.deleted_at IS NULL) END AS remaining_sessions
    FROM crm.appointment_m1 a
    JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
    JOIN crm.shop s ON s.id = a.shop_id
    JOIN crm.shop_settings settings ON settings.shop_id = a.shop_id
    LEFT JOIN crm.sms_templates template ON template.shop_id = a.shop_id AND template.template_key = 'pre_visit'
    LEFT JOIN crm.customer_pass pass ON pass.shop_id = a.shop_id AND pass.customer_id = a.customer_id
      AND pass.is_primary AND pass.is_active
    WHERE a.shop_id = $1 AND a.id = $2`, [shopId, appointmentId]);
  return input;
}

function renderReminder(input: ReminderInputs) {
  const rendered = input.template_body ? renderSmsTemplate('pre_visit', input.template_body, {
    customerName: input.customer_name,
    shopName: input.shop_name,
    shopLocation: input.shop_location,
    appointmentStart: input.start_at,
    timezone: input.timezone,
    menuName: input.menu_name,
    walletBalance: Number(input.wallet_balance),
    passName: input.pass_name,
    remainingSessions: input.remaining_sessions === null ? null : Number(input.remaining_sessions),
    ownerContactPhone: input.owner_contact_phone,
  }) : null;
  return rendered?.ok ? rendered.value : null;
}
