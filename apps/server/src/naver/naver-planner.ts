import type { PoolClient } from 'pg';

// 네이버 작업 계획기(M9 3-2·M9-R6·R7·R11, D-63·D-109). 우리 캘린더가 기준이고 네이버를 거기에 맞춘다.
// 예약·관리 불가 시간을 저장한 같은 트랜잭션(매장 쓰기 잠금 안)에서 부른다. 저장이 롤백되면 작업도 없다.
// - 원하는 상태: 살아 있는 네이버 밖 예약·관리 불가 시간의 시간(네이버 시간 단위 바깥쪽으로 넓힘)이 막혀 있다.
// - 지금 상태: 이 대상의 마지막 성공·실행 중 막기 작업이 막은 시간(풀기면 없음).
// - 둘이 다르면 막기·옮기기·풀기 하나를 넣고, 기다리던 작업은 대체(newer_state)한다. 같으면 아무것도 넣지 않는다.
// 네이버에서 온 예약은 막지 않고, 캘린더에서 시간을 바꾸거나 취소하면 네이버에서도 바꾸거나 취소한다(change_booking·cancel_booking).
//   되돌리기(voided)는 네이버를 건드리지 않는다(DEC-213).
//   네이버가 아는 시각 = 이 예약의 마지막 성공·실행 중 확정·변경 작업의 시각, 없으면 바꾸기 직전 캘린더 시각(previousStart).
//   예약 번호는 그 앞 작업(요청 확정)에 있던 번호를 잇는다. 손님 정보는 작업에 넣지 않는다(3-2-R1).
// 네이버 연결이 없거나, 동의 전이거나, 쓰기 방식이 off면 작업을 만들지 않는다(AC-3-6-3).
// ASSUMPTION: 담당자를 지정한 관리 불가 시간도 매장 전체 시간으로 막는다(1인 매장 기준). 여러 담당자 매장은 PM 확인 뒤 나눈다.

export type NaverTarget = { kind: 'appointment' | 'calendar_block'; id: string };

/** 막아 둘 필요가 없는 상태. 완료·노쇼는 이미 지난 시간이라 풀지 않는다. */
const RELEASED_APPOINTMENT = ['cancelled', 'voided'];
const BLOCK_KINDS = ['block_time', 'move_block', 'release_block'];

interface Range { start: Date; end: Date }

/** 네이버 시간 단위 바깥쪽으로 넓힌다. 서울은 정시 단위 시차라 UTC 기준으로 잘라도 같다. */
export function widen(range: Range, slotMinutes: number): Range {
  const step = slotMinutes * 60_000;
  return {
    start: new Date(Math.floor(range.start.getTime() / step) * step),
    end: new Date(Math.ceil(range.end.getTime() / step) * step),
  };
}

const same = (a: Range | null, b: Range | null) =>
  a === b || (a !== null && b !== null && a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime());

export interface SyncOptions {
  /** 바꾸기 직전 캘린더 시작 시각. 네이버에서 온 예약의 "네이버가 아는 시각"을 작업 기록으로 모를 때 쓴다. */
  previousStart?: Date;
  now?: Date;
}

export async function syncNaverTarget(client: PoolClient, shopId: string, target: NaverTarget, options: SyncOptions = {}): Promise<void> {
  const now = options.now ?? new Date();
  // 네이버 표 권한이 없는 역할(AI 실행 bv_ai_executor 등)의 쓰기는 계획하지 않는다. 실패로 쓰기 트랜잭션을 깨지 않게 먼저 묻는다.
  // ASSUMPTION: AI 실행 경로가 열리면 그 역할에도 같은 권한을 연다(지금은 부르는 곳이 없다).
  const { rows: [access] } = await client.query<{ ok: boolean }>(
    "SELECT has_any_column_privilege('crm.naver_job', 'INSERT') AND has_column_privilege('crm.naver_connection', 'write_mode', 'SELECT') AS ok");
  if (!access?.ok) return;
  const { rows: [connection] } = await client.query<{ usable: boolean; slot_minutes: number }>(`
    SELECT (write_mode <> 'off' AND consented_at IS NOT NULL AND status IN ('connected', 'relogin_required')) AS usable, slot_minutes
      FROM crm.naver_connection WHERE shop_id = $1`, [shopId]);
  if (!connection?.usable) return;

  const desired = await readDesired(client, shopId, target);
  if (desired === 'skip') return;
  if (desired.naver) return syncNaverBooking(client, shopId, target.id, desired, options.previousStart, now);
  const want = desired.range ? widen(desired.range, connection.slot_minutes) : null;

  const { rows: [last] } = await client.query<{ kind: string; slot_start_at: Date; slot_end_at: Date }>(`
    SELECT kind, slot_start_at, slot_end_at FROM crm.naver_job
     WHERE shop_id = $1 AND target_kind = $2 AND target_id = $3 AND status IN ('succeeded', 'running') AND kind = ANY($4::text[])
     ORDER BY (status = 'running') DESC, coalesce(finished_at, started_at) DESC, created_at DESC
     LIMIT 1`, [shopId, target.kind, target.id, BLOCK_KINDS]);
  const have: Range | null = last && last.kind !== 'release_block' ? { start: last.slot_start_at, end: last.slot_end_at } : null;

  // 새 계획이 생기면 기다리던 작업은 더 이상 맞지 않는다.
  await client.query(`
    UPDATE crm.naver_job SET status = 'superseded', reason_code = 'newer_state', finished_at = clock_timestamp()
     WHERE shop_id = $1 AND target_kind = $2 AND target_id = $3 AND status IN ('queued', 'blocked')`,
  [shopId, target.kind, target.id]);

  // 지난 구간은 네이버에서 막거나 풀 대상이 아니다(#316 Codex P2). 둘 다 지금 시각이 든 칸부터로 자른다 —
  // 미래 구간에서 과거로 옮기면 move_block이 아니라 release_block, 지난 구간끼리만 바뀌면 할 일이 없다.
  const nowSlot = widen({ start: now, end: now }, connection.slot_minutes).start;
  const future = (r: Range | null): Range | null => (r === null || r.end <= now ? null : { start: r.start < nowSlot ? nowSlot : r.start, end: r.end });
  const wantAhead = future(want);
  const haveAhead = future(have);
  if (same(wantAhead, haveAhead)) return;

  const kind = wantAhead && haveAhead ? 'move_block' : wantAhead ? 'block_time' : 'release_block';
  const slot = wantAhead ?? haveAhead!;
  const previous = kind === 'move_block' ? haveAhead : null;
  await client.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key,
      slot_start_at, slot_end_at, previous_slot_start_at, previous_slot_end_at, max_attempts, requested_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 2, clock_timestamp())
    ON CONFLICT (shop_id, idempotency_key) DO NOTHING`,
  [shopId, kind, target.kind, target.id, desired.version, `${kind}:${target.kind}:${target.id}:${desired.version}`,
    slot.start, slot.end, previous?.start ?? null, previous?.end ?? null]);
}

interface Desired { version: number; range: Range | null; naver?: { status: string; start: Date } }

/**
 * 네이버에서 온 예약(M9-R7·R9, D-63): 캘린더에서 시각을 바꾸면 change_booking, 취소면 cancel_booking(되돌리기는 그대로, DEC-213).
 * 완료·노쇼는 네이버에 할 일이 없다. 네이버가 아직 확정 전(요청 확정 작업이 기다리거나 도는 중)이면 그 작업이 끝난 뒤
 * 다음 저장에서 맞춘다. ASSUMPTION: 그 사이의 변경은 원장이 다시 저장하거나 후속 조치 카드로 본다.
 */
async function syncNaverBooking(
  client: PoolClient, shopId: string, id: string, desired: Desired, previousStart: Date | undefined, now: Date,
): Promise<void> {
  const naver = desired.naver!;
  const { rows: [confirming] } = await client.query(`
    SELECT 1 FROM crm.naver_job WHERE shop_id = $1 AND target_kind = 'appointment' AND target_id = $2
       AND kind = 'confirm_request' AND status IN ('queued', 'running', 'blocked') LIMIT 1`, [shopId, id]);
  if (confirming) return;
  const { rows: [last] } = await client.query<{ kind: string; slot_start_at: Date; naver_booking_ref: string | null }>(`
    SELECT kind, slot_start_at, naver_booking_ref FROM crm.naver_job
     WHERE shop_id = $1 AND target_kind = 'appointment' AND target_id = $2 AND status IN ('succeeded', 'running')
       AND kind IN ('confirm_request', 'change_booking', 'cancel_booking')
     ORDER BY (status = 'running') DESC, coalesce(finished_at, started_at) DESC, created_at DESC
     LIMIT 1`, [shopId, id]);
  const { rows: [withRef] } = await client.query<{ naver_booking_ref: string }>(`
    SELECT naver_booking_ref FROM crm.naver_job WHERE shop_id = $1 AND target_kind = 'appointment' AND target_id = $2
       AND naver_booking_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [shopId, id]);
  if (last?.kind === 'cancel_booking') return;
  const naverStart = last?.slot_start_at ?? previousStart;
  if (!naverStart) return;

  await client.query(`
    UPDATE crm.naver_job SET status = 'superseded', reason_code = 'newer_state', finished_at = clock_timestamp()
     WHERE shop_id = $1 AND target_kind = 'appointment' AND target_id = $2 AND status IN ('queued', 'blocked')
       AND kind IN ('change_booking', 'cancel_booking')`, [shopId, id]);

  // 되돌리기(voided)는 네이버 예약을 그대로 둔다(DEC-213 — 원장이 네이버에서 직접 취소). 취소(cancelled)만 네이버에서도 취소한다.
  // ASSUMPTION: 네이버 취소 알림으로 캘린더를 취소한 경우(#334 cancelFromNaver)도 작업이 생기지만, 실행기가 이미 취소된 것을 보고
  // 누르지 않고 끝낸다(already_applied). 그 길이 머지되면 출처를 넘겨 작업을 만들지 않게 바꾼다.
  if (naver.status === 'voided') return;
  const cancelled = naver.status === 'cancelled';
  if (!cancelled && (naver.status !== 'scheduled' || naver.start.getTime() === naverStart.getTime())) return;
  if (naverStart <= now && (cancelled || naver.start <= now)) return;
  const kind = cancelled ? 'cancel_booking' : 'change_booking';
  await client.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key,
      slot_start_at, previous_slot_start_at, naver_booking_ref, max_attempts, requested_at)
    VALUES ($1, $2, 'appointment', $3, $4, $5, $6, $7, $8, 2, clock_timestamp())
    ON CONFLICT (shop_id, idempotency_key) DO NOTHING`,
  [shopId, kind, id, desired.version, `${kind}:appointment:${id}:${desired.version}`,
    cancelled ? naverStart : naver.start, cancelled ? null : naverStart, withRef?.naver_booking_ref ?? null]);
}

async function readDesired(client: PoolClient, shopId: string, target: NaverTarget): Promise<'skip' | Desired> {
  if (target.kind === 'appointment') {
    const { rows: [row] } = await client.query<{ status: string; created_source: string; version: number; start_at: Date; end_at: Date }>(`
      SELECT status, created_source, version, lower(occupied) AS start_at, upper(occupied) AS end_at
        FROM crm.appointment WHERE shop_id = $1 AND id = $2`, [shopId, target.id]);
    if (!row) return 'skip';
    if (row.created_source === 'naver') return { version: row.version, range: null, naver: { status: row.status, start: row.start_at } };
    return { version: row.version, range: RELEASED_APPOINTMENT.includes(row.status) ? null : { start: row.start_at, end: row.end_at } };
  }
  const { rows: [row] } = await client.query<{ status: string; version: number; start_at: Date; end_at: Date }>(
    'SELECT status, version, start_at, end_at FROM crm.calendar_block WHERE shop_id = $1 AND id = $2', [shopId, target.id]);
  if (!row) return 'skip';
  return { version: row.version, range: row.status === 'removed' ? null : { start: row.start_at, end: row.end_at } };
}
