import type { PoolClient } from 'pg';

export interface PreVisitTime {
  startAt: Date;
  now: Date;
  timezone: string;
}

interface PlannedTime {
  scheduledAt: Date;
  quietHourAdjusted: boolean;
}

export async function planPreVisit(
  client: PoolClient,
  { startAt, now, timezone, leadHours = 24, aiAppliedAt = null }: PreVisitTime & {
    leadHours?: number;
    aiAppliedAt?: Date | null;
  },
): Promise<PlannedTime & { status: 'scheduled' | 'skipped_last_minute' }> {
  if (!Number.isInteger(leadHours) || leadHours < 1 || leadHours > 168) {
    throw new RangeError('pre-visit leadHours must be an integer from 1 to 168');
  }
  const { rows: [plan] } = await client.query<PlannedTime>(
    `WITH base AS (
       SELECT $1::timestamptz - make_interval(hours => $3) AS target
     ), local_target AS (
       SELECT target, target AT TIME ZONE $2::text AS wall_time FROM base
     ), adjusted AS (
       SELECT CASE
         WHEN wall_time::time < time '08:00' THEN (wall_time::date - 1 + time '20:00') AT TIME ZONE $2::text
         WHEN wall_time::time >= time '21:00' THEN (wall_time::date + time '20:00') AT TIME ZONE $2::text
         ELSE target
       END AS send_at, (wall_time::time < time '08:00' OR wall_time::time >= time '21:00') AS quiet_adjusted
       FROM local_target
     )
     SELECT CASE WHEN send_at >= $4::timestamptz
       THEN greatest(send_at, $4::timestamptz + interval '10 minutes') ELSE send_at END AS "scheduledAt",
       quiet_adjusted AS "quietHourAdjusted" FROM adjusted`,
    [startAt, timezone, leadHours, aiAppliedAt],
  );
  const scheduledAt = plan!.scheduledAt;
  return { ...plan!, status: scheduledAt > now && scheduledAt < startAt ? 'scheduled' : 'skipped_last_minute' };
}

/** Call after reading and locking the due row, before reserving quota or contacting the provider. */
export async function preVisitDispatchTiming(
  client: PoolClient,
  { startAt, now, timezone }: PreVisitTime,
): Promise<{ status: 'ready' | 'skipped_last_minute' } | { status: 'deferred'; scheduledAt: Date }> {
  if (startAt <= now) return { status: 'skipped_last_minute' };
  const nextMorning = await quietHoursNextMorning(client, now, timezone);
  if (!nextMorning) return { status: 'ready' };
  if (nextMorning.getTime() > startAt.getTime() - 30 * 60_000) return { status: 'skipped_last_minute' };
  return { status: 'deferred', scheduledAt: nextMorning };
}

/** 매장 시간대 21:00~08:00이면 다음 08:00을, 아니면 null을 돌려준다(사전 안내 발송 시점, M8-R9 사후 문자). */
export async function quietHoursNextMorning(client: PoolClient, now: Date, timezone: string): Promise<Date | null> {
  const { rows: [row] } = await client.query<{ nextMorning: Date | null }>(
    `WITH local_clock AS (
       SELECT $1::timestamptz AT TIME ZONE $2::text AS wall_time
     )
     SELECT CASE
       WHEN wall_time::time < time '08:00' THEN (wall_time::date + time '08:00') AT TIME ZONE $2::text
       WHEN wall_time::time >= time '21:00' THEN (wall_time::date + 1 + time '08:00') AT TIME ZONE $2::text
     END AS "nextMorning" FROM local_clock`,
    [now, timezone],
  );
  return row!.nextMorning;
}
