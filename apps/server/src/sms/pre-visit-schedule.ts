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

/**
 * 사전 안내 예정 시각(M07 S6-R1, M7-R3, M7-R11).
 * 1. 예약 − leadHours. 밤(21:00~07:59)이면 바로 앞 20:00으로 당긴다.
 * 2. AI가 반영한 예약은 반영 + 10분보다 이르게 보내지 않는다(D-35).
 * 3. 그 시각이 이미 지났으면 D-115: 지금 < 예약 당일 08:00이고 당일 08:00(AI면 +10분 늦춤 뒤)이
 *    시작 30분 전 이전이면 당일 08:00에 보낸다. 아니면 건너뛴다.
 */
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
  const { rows: [plan] } = await client.query<PlannedTime & { scheduled: boolean }>(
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
     ), delayed AS (
       SELECT CASE WHEN send_at >= $4::timestamptz
         THEN greatest(send_at, $4::timestamptz + interval '10 minutes') ELSE send_at END AS send_at, quiet_adjusted
       FROM adjusted
     ), morning AS (
       SELECT (($1::timestamptz AT TIME ZONE $2::text)::date + time '08:00') AT TIME ZONE $2::text AS same_day
     ), fallback AS (
       SELECT same_day, coalesce(greatest(same_day, $4::timestamptz + interval '10 minutes'), same_day) AS send_at
       FROM morning
     )
     SELECT
       CASE WHEN d.send_at > $5::timestamptz THEN d.send_at ELSE f.send_at END AS "scheduledAt",
       CASE WHEN d.send_at > $5::timestamptz THEN d.quiet_adjusted ELSE false END AS "quietHourAdjusted",
       CASE WHEN d.send_at > $5::timestamptz THEN d.send_at < $1::timestamptz
         ELSE $5::timestamptz < f.same_day AND f.send_at <= $1::timestamptz - interval '30 minutes' END AS scheduled
     FROM delayed d CROSS JOIN fallback f`,
    [startAt, timezone, leadHours, aiAppliedAt, now],
  );
  const { scheduled, ...time } = plan!;
  return { ...time, status: scheduled ? 'scheduled' : 'skipped_last_minute' };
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
