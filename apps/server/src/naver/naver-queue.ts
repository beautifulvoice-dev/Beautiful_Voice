import type { PoolClient } from 'pg';
import { recordFlowEvent } from '../common/action-log';
import type { DatabaseService } from '../database.service';

type SystemDb = Pick<DatabaseService, 'withSystem'>;

// 네이버 작업 대기 줄(060 naver_job)을 실행기가 집고 끝내는 곳. M9: 3-2-R3 한 번만, 3-3-R2 4분 기한, 3-5 벽이면 멈춤.
// 실행기는 bv_system으로만 돈다. 매장을 고르는 훑기만 매장 범위 없이 하고, 쓰기는 매장마다 app.shop_id를 세운다.
// 한 매장에는 브라우저가 하나라 실행 중 작업도 하나다(매장 잠금 안에서 확인).
// 손님 이름·번호·화면 글은 여기에 오지 않는다. 대상은 id·시간·네이버 예약 번호뿐이다.

export type NaverJobKind = 'confirm_request' | 'block_time' | 'move_block' | 'release_block' | 'change_booking' | 'cancel_booking';
export type WallReason = 'wall_login' | 'wall_captcha' | 'wall_two_factor';
export type FailReason = 'unknown_dialog' | 'target_not_found' | 'ambiguous' | 'verify_failed' | 'runner_error';

export interface ClaimedNaverJob {
  id: string;
  shopId: string;
  kind: NaverJobKind;
  targetKind: 'appointment' | 'calendar_block';
  targetId: string;
  targetVersion: number;
  slotStartAt: Date | null;
  slotEndAt: Date | null;
  previousSlotStartAt: Date | null;
  previousSlotEndAt: Date | null;
  naverBookingRef: string | null;
  attempts: number;
  maxAttempts: number;
  deadlineAt: Date | null;
  traceId: string;
  /** 끝낼 때 이 판이 그대로여야 한다(임대를 잃었으면 결과를 쓰지 않는다). */
  version: number;
  connection: { writeMode: 'test_account' | 'live'; stateRef: string; slotMinutes: number };
}

export type NaverJobOutcome =
  | { status: 'succeeded'; result: 'applied' | 'already_applied'; heldSlots?: { start: string; preExisting: boolean }[] }
  | { status: 'blocked'; reason: WallReason }
  | { status: 'failed'; reason: FailReason; retryable: boolean };

export interface StepInfo { failedStep?: number; recipeVersion?: string; elapsedMs?: number }

export const NAVER_LEASE_SECONDS = 120;
/** 다시 시도까지 기다리는 시간. 요청 확정은 4분 기한 안에 한 번 다시 시도한다(3-3-R2). */
export const NAVER_RETRY_SECONDS = 20;

interface JobRow {
  id: string; shop_id: string; kind: NaverJobKind; target_kind: 'appointment' | 'calendar_block'; target_id: string;
  target_version: number; slot_start_at: Date | null; slot_end_at: Date | null; previous_slot_start_at: Date | null;
  previous_slot_end_at: Date | null; naver_booking_ref: string | null; attempts: number; max_attempts: number;
  deadline_at: Date | null; trace_id: string | null; version: number;
}

const setShop = (client: PoolClient, shopId: string) =>
  client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [shopId]);

const logResult = (client: PoolClient, job: { id: string; shop_id: string; trace_id: string | null },
  resultCode: 'done' | 'failed' | 'stopped', reasonCode: string | null, elapsedMs?: number) =>
  recordFlowEvent(client, job.shop_id, job.trace_id ?? job.id, { eventType: 'naver.job_result', resultCode }, {
    actor: 'system', target: { kind: 'naver_job', id: job.id }, reasonCode: reasonCode ?? undefined, elapsedMs,
  });

export interface ClaimOptions {
  leaseSeconds?: number;
  /** 이 실행기가 다룰 쓰기 방식. 실제 매장(live)은 실제 화면 절차가 준비된 실행기만 넣는다. */
  writeModes?: ('test_account' | 'live')[];
}

/**
 * 집을 수 있는 작업 하나를 실행 중으로 바꿔 돌려준다. 없으면 null.
 * 동의·연결됨·쓰기 방식(off 아님) 세 가지가 맞는 매장만 본다(AC-3-6-3). 기한이 지난 작업은 집지 않고 실패로 끝낸다.
 */
export async function claimNaverJob(db: SystemDb, options: ClaimOptions = {}): Promise<ClaimedNaverJob | null> {
  const leaseSeconds = options.leaseSeconds ?? NAVER_LEASE_SECONDS;
  const writeModes = options.writeModes ?? ['test_account'];
  const candidates = await db.withSystem(async (client) => (await client.query<{ id: string; shop_id: string }>(`
    SELECT j.id, j.shop_id
      FROM crm.naver_job j
      JOIN crm.naver_connection c ON c.shop_id = j.shop_id
     WHERE j.status = 'queued' AND j.next_attempt_at <= clock_timestamp()
       AND c.status = 'connected' AND c.write_mode = ANY($1::text[]) AND c.consented_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM crm.naver_job r WHERE r.shop_id = j.shop_id AND r.status = 'running')
     ORDER BY j.next_attempt_at, j.id
     LIMIT 20`, [writeModes])).rows);

  for (const candidate of candidates) {
    const claimed = await db.withSystem(async (client) => {
      await setShop(client, candidate.shop_id);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('naver_runner:' || $1::text, 0))", [candidate.shop_id]);
      const { rows: [connection] } = await client.query<{ write_mode: 'test_account' | 'live'; state_ref: string; slot_minutes: number }>(`
        SELECT write_mode, state_ref, slot_minutes FROM crm.naver_connection
         WHERE shop_id = $1 AND status = 'connected' AND write_mode = ANY($2::text[]) AND consented_at IS NOT NULL`,
      [candidate.shop_id, writeModes]);
      if (!connection) return null;
      const { rows: [busy] } = await client.query(
        "SELECT 1 FROM crm.naver_job WHERE shop_id = $1 AND status = 'running' LIMIT 1", [candidate.shop_id]);
      if (busy) return null;
      const { rows: [row] } = await client.query<JobRow & { expired: boolean }>(`
        SELECT *, (deadline_at IS NOT NULL AND deadline_at <= clock_timestamp()) AS expired FROM crm.naver_job
         WHERE shop_id = $1 AND id = $2 AND status = 'queued' AND next_attempt_at <= clock_timestamp()
         FOR UPDATE SKIP LOCKED`, [candidate.shop_id, candidate.id]);
      if (!row) return null;
      if (row.expired) {
        await client.query(`
          UPDATE crm.naver_job SET status = 'failed', reason_code = 'deadline_exceeded', finished_at = clock_timestamp()
           WHERE shop_id = $1 AND id = $2`, [row.shop_id, row.id]);
        await logResult(client, row, 'failed', 'deadline_exceeded');
        return null;
      }
      const { rows: [running] } = await client.query<JobRow>(`
        UPDATE crm.naver_job
           SET status = 'running', attempts = attempts + 1, reason_code = NULL,
               lease_until = clock_timestamp() + make_interval(secs => $3), started_at = coalesce(started_at, clock_timestamp())
         WHERE shop_id = $1 AND id = $2
         RETURNING *`, [row.shop_id, row.id, leaseSeconds]);
      return { row: running!, connection };
    });
    if (claimed) return toClaimed(claimed.row, claimed.connection);
  }
  return null;
}

function toClaimed(row: JobRow, c: { write_mode: 'test_account' | 'live'; state_ref: string; slot_minutes: number }): ClaimedNaverJob {
  return {
    id: row.id, shopId: row.shop_id, kind: row.kind, targetKind: row.target_kind, targetId: row.target_id,
    targetVersion: row.target_version, slotStartAt: row.slot_start_at, slotEndAt: row.slot_end_at,
    previousSlotStartAt: row.previous_slot_start_at, previousSlotEndAt: row.previous_slot_end_at,
    naverBookingRef: row.naver_booking_ref, attempts: row.attempts, maxAttempts: row.max_attempts,
    deadlineAt: row.deadline_at, traceId: row.trace_id ?? row.id, version: row.version,
    connection: { writeMode: c.write_mode, stateRef: c.state_ref, slotMinutes: c.slot_minutes },
  };
}

export type FinishResult = 'succeeded' | 'blocked' | 'requeued' | 'failed' | 'lease_lost';

/**
 * 실행 결과를 남긴다. 임대를 잃었으면(판이 바뀜) 아무것도 쓰지 않는다.
 * 벽이면 작업은 막힘으로 두고 연결을 "다시 로그인 필요"로 바꿔 그 매장의 다른 작업도 멈춘다(3-5-R1, AC-M9-12).
 * 다시 할 수 있는 실패는 횟수와 기한이 남으면 대기 줄로 돌린다.
 */
export async function finishNaverJob(
  db: SystemDb, job: Pick<ClaimedNaverJob, 'id' | 'shopId' | 'version'>, outcome: NaverJobOutcome, info: StepInfo = {},
): Promise<FinishResult> {
  return db.withSystem(async (client) => {
    await setShop(client, job.shopId);
    const { rows: [row] } = await client.query<JobRow & { tries_left: boolean; time_left: boolean }>(`
      SELECT *, attempts < max_attempts AS tries_left,
             (deadline_at IS NULL OR deadline_at > clock_timestamp() + make_interval(secs => $4)) AS time_left
        FROM crm.naver_job
       WHERE shop_id = $1 AND id = $2 AND status = 'running' AND version = $3
       FOR UPDATE`, [job.shopId, job.id, job.version, NAVER_RETRY_SECONDS]);
    if (!row) return 'lease_lost';
    const step = [info.failedStep ?? null, info.recipeVersion ?? null, info.elapsedMs ?? null];

    if (outcome.status === 'succeeded') {
      await client.query(`
        UPDATE crm.naver_job SET status = 'succeeded', result_code = $3, held_slots = $4::jsonb, lease_until = NULL,
               finished_at = clock_timestamp(), failed_step = NULL, recipe_version = $5, elapsed_ms = $6
         WHERE shop_id = $1 AND id = $2`,
      [job.shopId, job.id, outcome.result, JSON.stringify(outcome.heldSlots ?? []), step[1], step[2]]);
      await logResult(client, row, 'done', outcome.result, info.elapsedMs);
      return 'succeeded';
    }
    if (outcome.status === 'blocked') {
      await client.query(`
        UPDATE crm.naver_job SET status = 'blocked', reason_code = $3, lease_until = NULL,
               failed_step = $4, recipe_version = $5, elapsed_ms = $6
         WHERE shop_id = $1 AND id = $2`, [job.shopId, job.id, outcome.reason, ...step]);
      await client.query(`
        UPDATE crm.naver_connection SET status = 'relogin_required', blocked_reason = $2
         WHERE shop_id = $1 AND status = 'connected'`, [job.shopId, outcome.reason]);
      await logResult(client, row, 'stopped', outcome.reason, info.elapsedMs);
      return 'blocked';
    }
    if (outcome.retryable && row.tries_left && row.time_left) {
      await client.query(`
        UPDATE crm.naver_job SET status = 'queued', reason_code = $3, lease_until = NULL,
               next_attempt_at = clock_timestamp() + make_interval(secs => $7),
               failed_step = $4, recipe_version = $5, elapsed_ms = $6
         WHERE shop_id = $1 AND id = $2`, [job.shopId, job.id, outcome.reason, ...step, NAVER_RETRY_SECONDS]);
      return 'requeued';
    }
    // 다시 할 수 있는 실패인데 못 돌리면 원인을 가른다: 횟수를 다 썼으면 attempts_exhausted, 횟수는 남았는데 기한이 모자라면 deadline_exceeded.
    const reason = !outcome.retryable ? outcome.reason : row.tries_left ? 'deadline_exceeded' : 'attempts_exhausted';
    await client.query(`
      UPDATE crm.naver_job SET status = 'failed', reason_code = $3, lease_until = NULL, finished_at = clock_timestamp(),
             failed_step = $4, recipe_version = $5, elapsed_ms = $6
       WHERE shop_id = $1 AND id = $2`, [job.shopId, job.id, reason, ...step]);
    await logResult(client, row, 'failed', reason, info.elapsedMs);
    return 'failed';
  });
}

/** 임대가 지난 실행 중 작업(실행기가 죽음)을 되돌린다. 횟수가 남으면 대기 줄로, 아니면 실패. 돌려 놓은 수를 돌려준다. */
export async function recoverExpiredNaverLeases(db: SystemDb): Promise<number> {
  const expired = await db.withSystem(async (client) => (await client.query<{ id: string; shop_id: string }>(`
    SELECT id, shop_id FROM crm.naver_job WHERE status = 'running' AND lease_until < clock_timestamp()
     ORDER BY lease_until LIMIT 50`)).rows);
  let recovered = 0;
  for (const { id, shop_id: shopId } of expired) {
    recovered += await db.withSystem(async (client) => {
      await setShop(client, shopId);
      const { rows: [row] } = await client.query<JobRow & { can_retry: boolean }>(`
        SELECT *, (attempts < max_attempts AND (deadline_at IS NULL OR deadline_at > clock_timestamp())) AS can_retry
          FROM crm.naver_job
         WHERE shop_id = $1 AND id = $2 AND status = 'running' AND lease_until < clock_timestamp()
         FOR UPDATE SKIP LOCKED`, [shopId, id]);
      if (!row) return 0;
      if (row.can_retry) {
        await client.query(`
          UPDATE crm.naver_job SET status = 'queued', reason_code = 'runner_error', lease_until = NULL,
                 next_attempt_at = clock_timestamp()
           WHERE shop_id = $1 AND id = $2`, [shopId, id]);
      } else {
        const reason = row.attempts >= row.max_attempts ? 'attempts_exhausted' : 'deadline_exceeded';
        await client.query(`
          UPDATE crm.naver_job SET status = 'failed', reason_code = $3, lease_until = NULL, finished_at = clock_timestamp()
           WHERE shop_id = $1 AND id = $2`, [shopId, id, reason]);
        await logResult(client, row, 'failed', reason);
      }
      return 1;
    });
  }
  return recovered;
}

/**
 * 이 대상의 마지막 성공 막기·옮기기·풀기 작업이 실제로 막은 칸. 옮기기·풀기가 "우리가 막은 칸"만 풀 때 쓴다.
 * 마지막이 풀기였으면 빈 목록이다.
 */
export async function lastHeldSlots(
  db: SystemDb, job: Pick<ClaimedNaverJob, 'id' | 'shopId' | 'targetKind' | 'targetId'>,
): Promise<{ start: string; preExisting: boolean }[]> {
  return db.withSystem(async (client) => {
    await setShop(client, job.shopId);
    const { rows: [row] } = await client.query<{ held_slots: { start: string; preExisting: boolean }[] }>(`
      SELECT held_slots FROM crm.naver_job
       WHERE shop_id = $1 AND target_kind = $2 AND target_id = $3 AND id <> $4 AND status = 'succeeded'
         AND kind IN ('block_time', 'move_block', 'release_block')
       ORDER BY finished_at DESC, id DESC
       LIMIT 1`, [job.shopId, job.targetKind, job.targetId, job.id]);
    return row?.held_slots ?? [];
  });
}
