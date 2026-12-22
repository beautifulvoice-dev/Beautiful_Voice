import { normalizePhone } from '@bv/customers';
import { renderSmsTemplate, type RenderedSms } from '@bv/sms';
import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { latestTraceEvent, recordActionLog } from '../common/action-log';
import { cycleDeductionChanged } from '../wallet/deduct-cancel-sms';
import { errorCause } from '../common/error-cause';
import { lockShopWrites } from '../common/shop-lock';
import type { DatabaseService } from '../database.service';
import { preVisitDispatchTiming, quietHoursNextMorning } from './pre-visit-schedule';

interface SmsDelivery {
  id: string;
  recipient: string;
  body: string;
  type: 'SMS' | 'LMS';
  title: string | null;
}

export type Deliver = (message: SmsDelivery) => Promise<
  | { status: 'sent'; providerId: string }
  | { status: 'failed' | 'unknown' | 'not_accepted' | 'halt' }
>;

interface DueMessage extends SmsDelivery {
  actionCardId: string | null;
  kind: 'pre_visit_auto' | 'post_visit_approved' | 'booking_confirmed' | 'booking_changed' | 'booking_cancelled';
  pendingStatus: 'scheduled' | 'queued';
  startAt: Date;
  timezone: string;
  version: number;
  retryCount: number;
  claimedAt: Date | null;
  quotaReservedAt: Date | null;
  validAppointment: boolean;
  eligibleCustomer: boolean;
  currentPhone: string | null;
  ownerPhone: string | null;
}

const retriesInMinutes = [1, 5, 15];
const logger = new Logger('SmsDispatch');

export async function dispatchSmsForShop(
  db: Pick<DatabaseService, 'withSystem'>,
  shopId: string,
  deliver: Deliver,
  {
    clock = () => new Date(),
    shouldContinue = () => true,
    testRecipient = null,
  }: { clock?: () => Date; shouldContinue?: () => boolean; testRecipient?: string | null } = {},
): Promise<void | 'halt'> {
  const inShop = <T>(run: (client: PoolClient) => Promise<T>) => db.withSystem(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [shopId]);
    return run(client);
  });

  await inShop(async (client) => {
    await client.query(`
      UPDATE crm.sms_messages SET status = 'unknown'
       WHERE shop_id = $1 AND kind IN ('pre_visit_auto', 'post_visit_approved', 'booking_confirmed', 'booking_changed', 'booking_cancelled') AND status = 'sending'
         AND claimed_at <= $2::timestamptz - interval '5 minutes'
         AND ($3::text IS NULL OR recipient_phone = $3)`, [shopId, clock(), testRecipient]);
  });

  for (let checked = 0; checked < 50 && shouldContinue(); checked++) {
    const claim = await inShop(async (client) => {
      await lockShopWrites(client, shopId);
      return claimDueSms(client, shopId, clock(), testRecipient);
    });
    if (claim === null) return;
    if (!claim) continue;

    const { id, recipient, body, type, title, version, retryCount, pendingStatus } = claim;
    let result: Awaited<ReturnType<Deliver>>;
    try {
      result = await deliver({ id, recipient, body, type, title });
    } catch (error) {
      // 보냈는지 모르는 문자는 다시 보내지 않는다. 까닭은 여기서만 알 수 있으니 남긴다(번호·본문은 넣지 않는다).
      logger.error(`SMS provider call failed in shop ${shopId}: ${errorCause(error)}`);
      result = { status: 'unknown' };
    }
    const retryDelay = result.status === 'not_accepted' ? retriesInMinutes[retryCount] : undefined;
    const outcome = retryDelay || result.status === 'halt'
      ? pendingStatus
      : result.status === 'not_accepted' ? 'failed' : result.status;
    await inShop(async (client) => {
      if (result.status === 'halt') await lockShopWrites(client, shopId);
      const { rows: [settled] } = await client.query(`
        UPDATE crm.sms_messages SET status = $4, provider_message_id = $5,
          scheduled_at = CASE WHEN $6::integer IS NULL THEN scheduled_at ELSE $7::timestamptz + make_interval(mins => $6) END,
          retry_count = retry_count + CASE WHEN $6::integer IS NULL THEN 0 ELSE 1 END
         WHERE shop_id = $1 AND id = $2 AND version = $3 AND status = 'sending' RETURNING id`,
      [shopId, id, version, outcome, result.status === 'sent' ? result.providerId : null, retryDelay ?? null, clock()]);
      if (result.status === 'halt') {
        const { rows } = await client.query(
          'UPDATE crm.shop SET sms_paused_at = $2 WHERE id = $1 AND sms_paused_at IS NULL RETURNING id',
          [shopId, clock()],
        );
        if (rows.length) {
          await recordDispatch(client, shopId, claim, 'provider_halt');
        }
      } else if (settled) {
        const resultCode = retryDelay ? 'retry_scheduled'
          : result.status === 'sent' ? 'accepted'
          : result.status === 'unknown' ? 'unknown' : 'failed';
        await recordDispatch(client, shopId, claim, resultCode);
      }
    });
    if (result.status === 'halt') return 'halt';
  }
}

async function claimDueSms(client: PoolClient, shopId: string, now: Date, testRecipient: string | null): Promise<DueMessage | false | null> {
  const { rows: [due] } = await client.query<DueMessage>(`
    SELECT m.id, m.recipient_phone AS recipient, m.rendered_body AS body, m.message_type AS type, m.lms_title AS title,
      m.kind, m.action_card_id AS "actionCardId", m.status AS "pendingStatus", m.version, m.retry_count AS "retryCount",
      m.claimed_at AS "claimedAt", m.quota_reserved_at AS "quotaReservedAt",
      a.start_at AS "startAt", s.timezone, c.phone AS "currentPhone", s.owner_contact_phone AS "ownerPhone",
      (a.customer_id = m.customer_id AND CASE m.kind
        WHEN 'pre_visit_auto' THEN a.status = 'scheduled' AND a.start_at = m.appointment_start_at
        -- J2: 등록 확정 문자도 예약이 그대로 예정일 때만(되돌리기·취소·시각 변경이면 보내지 않는다).
        WHEN 'booking_confirmed' THEN a.status = 'scheduled' AND a.start_at = m.appointment_start_at
          -- 등록 문자가 나가기 전에 시각을 옮겼다 되돌렸으면(A→B→A) 그 뒤 변경 문자가 손님 몫이다 — 두 통 보내지 않는다(#277 리뷰).
          -- 마지막 이동에서 끈 변경 문자는 앱 서버가 취소하므로 세지 않는다. 그때는 등록 문자 한 통만 나간다.
          AND NOT EXISTS (SELECT 1 FROM crm.sms_messages ch
            WHERE ch.shop_id = m.shop_id AND ch.appointment_id = m.appointment_id AND ch.kind = 'booking_changed'
              AND ch.created_at > m.created_at AND ch.status NOT IN ('cancelled', 'skipped_last_minute'))
        -- 변경 확정 문자도 같다: 그 뒤 다시 옮겼으면 옛 시각 문자는 보내지 않는다(새 시각 문자가 따로 있다).
        WHEN 'booking_changed' THEN a.status = 'scheduled' AND a.start_at = m.appointment_start_at
        -- D-143 취소 문자: 원장이 카드로 승인한 되돌린 예약에만(되돌린 예약은 다시 살아나지 않는다).
        WHEN 'booking_cancelled' THEN a.status = 'voided' AND a.start_at = m.appointment_start_at
        -- F02-a·D-151: 그 회차 차감을 취소했거나 고쳤거나 지웠으면 보내지 않는다. 발송 중 정리 뒤 통신사 거절로 대기에 돌아온 문자도 다음 선점에서 여기 걸린다.
        WHEN 'post_visit_approved' THEN a.status = 'completed' AND card.status = 'resolved' AND card.cycle_seq = a.cycle_seq
          AND NOT ${cycleDeductionChanged('m.shop_id', 'm.appointment_id', 'card.cycle_seq')}
      END) AS "validAppointment",
      (c.active AND NOT c.sms_opt_out) AS "eligibleCustomer"
      FROM crm.sms_messages m
      JOIN crm.appointment a ON a.shop_id = m.shop_id AND a.id = m.appointment_id
      JOIN crm.customer c ON c.shop_id = m.shop_id AND c.id = m.customer_id
      LEFT JOIN crm.action_cards card ON card.shop_id = m.shop_id AND card.id = m.action_card_id
      JOIN crm.shop s ON s.id = m.shop_id AND s.sms_paused_at IS NULL
     WHERE m.shop_id = $1 AND m.scheduled_at <= $2
       AND ($3::text IS NULL OR m.recipient_phone = $3)
       AND ((m.kind IN ('pre_visit_auto', 'booking_confirmed', 'booking_changed', 'booking_cancelled') AND m.status = 'scheduled')
         OR (m.kind = 'post_visit_approved' AND m.status = 'queued' AND m.action_card_id IS NOT NULL))
     ORDER BY m.scheduled_at, m.id LIMIT 1 FOR UPDATE OF m`, [shopId, now, testRecipient]);
  if (!due) return null;

  const phone = due.currentPhone && normalizePhone(due.currentPhone);
  let status: string = 'sending';
  let scheduledAt: Date | null = null;
  let event: 'quiet_hours' | 'rate_limited' | 'template_invalid' | 'owner_phone_missing' | null = null;
  if (!due.validAppointment || !due.eligibleCustomer || !phone || !phone.ok ||
      phone.kind !== 'mobile' || phone.phone !== due.recipient) {
    status = 'cancelled';
  } else if (!due.ownerPhone) {
    // S5-R9·M7-R14: 원장 연락 번호를 지웠으면 보내지 않는다. 선점 전 사전 안내는 보류로 두어 번호를 채우면 되살린다.
    status = due.kind === 'pre_visit_auto' && !due.claimedAt && !due.quotaReservedAt ? 'blocked_missing_vars' : 'cancelled';
    event = 'owner_phone_missing';
  } else if (due.kind === 'pre_visit_auto') {
    const timing = await preVisitDispatchTiming(client, { startAt: due.startAt, now, timezone: due.timezone });
    if (timing.status === 'deferred') {
      status = 'scheduled';
      scheduledAt = timing.scheduledAt;
      event = 'quiet_hours';
    } else if (timing.status === 'skipped_last_minute') {
      status = timing.status;
    }
  } else if (due.kind === 'booking_confirmed' || due.kind === 'booking_changed' || due.kind === 'booking_cancelled') {
    // S5-R4·M7-R4: 밤이면 다음 08:00으로 미루고, 미루는 사이 예약이 시작했으면 건너뛴다(AC-M7-6).
    const nextMorning = due.startAt > now ? await quietHoursNextMorning(client, now, due.timezone) : null;
    if (due.startAt <= now || (nextMorning && nextMorning >= due.startAt)) {
      status = 'skipped_last_minute';
    } else if (nextMorning) {
      status = 'scheduled';
      scheduledAt = nextMorning;
      event = 'quiet_hours';
    }
  } else if (due.kind === 'post_visit_approved') {
    // M8-R9: 21:00~08:00에 차례가 온 사후 문자는 대기 그대로 다음 08:00으로 미룬다(차감취소는 이 대기 문자도 취소한다).
    const nextMorning = await quietHoursNextMorning(client, now, due.timezone);
    if (nextMorning) {
      status = 'queued';
      scheduledAt = nextMorning;
      event = 'quiet_hours';
    }
  }
  if (status === 'sending' && !due.quotaReservedAt) {
    const { rows: [quota] } = await client.query<{ limited: boolean; nextMorning: Date }>(`
        WITH local_day AS (SELECT ($2::timestamptz AT TIME ZONE $3::text)::date AS day)
        -- M7-R5(D-72): 확정 문자(등록·변경·취소)는 번호당 4통에 넣지 않고(보내는 것도, 세는 것도) 매장 100통에는 센다(AC-M7-12).
        SELECT (SELECT count(*) >= 100
                    OR ($5::text NOT IN ('booking_confirmed', 'booking_changed', 'booking_cancelled')
                        AND count(*) FILTER (WHERE recipient_phone = $4
                          AND kind NOT IN ('booking_confirmed', 'booking_changed', 'booking_cancelled')) >= 4)
                  FROM crm.sms_messages
                 WHERE shop_id = $1 AND quota_reserved_at >= day::timestamp AT TIME ZONE $3::text
                   AND quota_reserved_at < (day + 1)::timestamp AT TIME ZONE $3::text) AS limited,
          (day + 1 + time '08:00') AT TIME ZONE $3::text AS "nextMorning"
        FROM local_day`, [shopId, now, due.timezone, due.recipient, due.kind]);
    if (quota!.limited) {
      event = 'rate_limited';
      if (due.kind !== 'pre_visit_auto') {
        // 사후·확정 문자는 한도에 걸리면 막고 후속 조치 카드로 보인다(M7 예외 칸, ST-M7-52 — 카드는 다음 PR).
        status = 'blocked_rate_limited';
      } else if (quota!.nextMorning.getTime() <= due.startAt.getTime() - 30 * 60_000) {
        status = 'scheduled';
        scheduledAt = quota!.nextMorning;
      } else {
        status = 'skipped_last_minute';
      }
    }
  }

  const refreshed = status === 'sending' && due.kind === 'pre_visit_auto' && !due.claimedAt && !due.quotaReservedAt
    ? await refreshReminder(client, due) : undefined;
  if (refreshed === null) {
    status = 'blocked_missing_vars';
    event = 'template_invalid';
  }
  const title = refreshed?.messageType === 'LMS' ? refreshed.title : null;
  const claim = refreshed
    ? await client.query<{ version: number }>(
      'SELECT version FROM crm.claim_rendered_pre_visit_sms($1, $2, $3, $4, $5, $6, $7)',
      [due.id, due.version, now, refreshed.body, refreshed.byteLength, refreshed.messageType, title],
    )
    : await client.query<{ version: number }>(`
      UPDATE crm.sms_messages SET status = $4, scheduled_at = coalesce($5, scheduled_at),
        claimed_at = CASE WHEN $4 = 'sending' THEN $6 ELSE claimed_at END,
        quota_reserved_at = CASE WHEN $4 = 'sending' THEN coalesce(quota_reserved_at, $6) ELSE quota_reserved_at END
       WHERE shop_id = $1 AND id = $2 AND version = $3 AND status = $7 RETURNING version`,
    [shopId, due.id, due.version, status, scheduledAt, now, due.pendingStatus]);
  const [updated] = claim.rows;
  if (updated && event) {
    await recordDispatch(client, shopId, due, event);
  }
  if (!updated || status !== 'sending') return false;
  const next = { ...due, version: updated.version };
  return refreshed ? { ...next, body: refreshed.body, type: refreshed.messageType, title } : next;
}

async function recordDispatch(
  client: PoolClient, shopId: string, message: DueMessage,
  resultCode: 'provider_halt' | 'quiet_hours' | 'rate_limited' | 'template_invalid' | 'owner_phone_missing' | 'retry_scheduled' | 'accepted' | 'unknown' | 'failed',
): Promise<void> {
  const traceId = message.actionCardId ?? message.id;
  const eventType = message.kind === 'pre_visit_auto' ? 'pre_visit_dispatch'
    : message.kind === 'booking_confirmed' ? 'booking_confirmed_dispatch'
    : message.kind === 'booking_changed' ? 'booking_changed_dispatch'
    : message.kind === 'booking_cancelled' ? 'booking_cancelled_dispatch' : 'post_visit_dispatch';
  const parent = await latestTraceEvent(client, shopId, traceId, [eventType, 'post_visit_queue', 'completion_approval']);
  await recordActionLog(client, shopId, traceId, { eventType, resultCode }, parent);
}

async function refreshReminder(client: PoolClient, due: DueMessage): Promise<RenderedSms | null> {
  const { rows: [inputs] } = await client.query<{
    template_body: string;
    customer_name: string;
    shop_name: string;
    shop_location: string;
    menu_name: string | null;
    pass_name: string | null;
    wallet_balance: string;
    remaining_sessions: string | null;
  }>('SELECT * FROM crm.pre_visit_sms_render_inputs($1)', [due.id]);
  if (!inputs) return null;
  const rendered = renderSmsTemplate('pre_visit', inputs.template_body, {
    customerName: inputs.customer_name,
    shopName: inputs.shop_name,
    shopLocation: inputs.shop_location,
    appointmentStart: due.startAt,
    timezone: due.timezone,
    menuName: inputs.menu_name,
    passName: inputs.pass_name,
    walletBalance: Number(inputs.wallet_balance),
    remainingSessions: inputs.remaining_sessions === null ? null : Number(inputs.remaining_sessions),
    ownerContactPhone: due.ownerPhone,
  });
  return rendered.ok ? rendered.value : null;
}
