// #297 나4 "최근 자동 반영" 목록과 24시간 되돌리기(AC-NAV-9, N-R8·N-R9, D-118·D-145·D-162).
// - 목록: 수락 없이 들어간 네이버 예약(naver_confirmed)과 네이버에서 끝난 취소 반영(naver_cancelled). 최근 7일, 반영 시각 내림차순.
// - 되돌리기: undoId = 자동 등록된 예약 id(되돌리기 기록은 예약의 revertible_until·첫 판 이력이다, 037·059).
//   판정·문자 정리는 PATCH status voided와 같다(AppointmentM1Service.revertAutoApplied). 네이버에서는 취소하지 않는다(DEC-213) → naverStillBooked.
// ASSUMPTION: 원장이 수락해 생긴 예약(card_accepted)은 이 목록에 넣지 않는다. 웹 "최근 등록"은 GET /api/appointments?revertible=true가 이미 준다.
import type { AutoAppliedItem, AutoAppliedPage, UndoResult } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { decodeTimestampCursor, parseLimit, toPage } from '../common/pagination';
import { invalid, UUID } from '../customers/customer.service';
import type { DatabaseService } from '../database.service';
import { settleBookingSmsOnRevert } from '../sms/booking-revert-sms';

const WINDOW_DAYS = 7;
const US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

interface Row extends Omit<AutoAppliedItem, 'appliedAt'> { rowId: string; appliedAt: string }

export async function listAutoApplied(
  client: PoolClient, shopId: string, query: { since?: string | string[]; cursor?: string | string[]; limit?: string | string[] },
): Promise<AutoAppliedPage> {
  const limit = parseLimit(query.limit);
  const cursor = decodeTimestampCursor(query.cursor);
  const since = readSince(query.since);
  const { rows } = await client.query<Row>(`
    SELECT * FROM (
      SELECT a.id AS "rowId", a.id AS "undoId", a.id AS "appointmentId", a.version AS "appointmentVersion", 'naver_confirmed' AS kind,
             coalesce(c.name, a.guest_name) AS "customerName", a.customer_id IS NOT NULL AS "customerLinked",
             to_char(a.start_at AT TIME ZONE 'UTC', ${US}) AS "startAt", NULL::text AS "previousStartAt", a.menu_name_snapshot AS "menuName",
             to_char(a.auto_applied_at AT TIME ZONE 'UTC', ${US}) AS "appliedAt",
             CASE WHEN a.status = 'scheduled' AND a.revertible_until > clock_timestamp()
                  THEN to_char(a.revertible_until AT TIME ZONE 'UTC', ${US}) END AS "revertibleUntil",
             (SELECT k.id FROM crm.action_cards k WHERE k.shop_id = a.shop_id AND k.kind = 'customer_link' AND k.appointment_id = a.id
                 AND k.status = 'pending' LIMIT 1) AS "customerLinkCardId"
        FROM crm.appointment a LEFT JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
       WHERE a.shop_id = $1 AND a.created_source = 'naver' AND a.auto_applied_at IS NOT NULL
      UNION ALL
      SELECT e.id, NULL, a.id, a.version, 'naver_cancelled', coalesce(c.name, a.guest_name), a.customer_id IS NOT NULL,
             to_char(a.start_at AT TIME ZONE 'UTC', ${US}), NULL, a.menu_name_snapshot,
             to_char(e.recorded_at AT TIME ZONE 'UTC', ${US}), NULL, NULL
        FROM crm.event_log e
        JOIN crm.appointment a ON a.shop_id = e.shop_id AND a.id = e.target_id
        LEFT JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
       WHERE e.shop_id = $1 AND e.event_type = 'appointment.auto_applied' AND e.result_code = 'cancelled'
    ) x
    WHERE x."appliedAt" >= to_char($2::timestamptz AT TIME ZONE 'UTC', ${US})
      AND ($3::text IS NULL OR (x."appliedAt", x."rowId") < ($3::text, $4::uuid))
    ORDER BY x."appliedAt" DESC, x."rowId" DESC LIMIT $5`,
  [shopId, since, cursor?.v ?? null, cursor?.id ?? null, limit + 1]);
  const page = toPage(rows, limit, (r) => ({ v: r.appliedAt, id: r.rowId }));
  return { ...page, items: page.items.map(toItem) };
}

function toItem(row: Row): AutoAppliedItem {
  const item: Partial<Row> = { ...row };
  delete item.rowId;
  return item as AutoAppliedItem;
}

/** POST /api/undo/{id}. 판정 순서는 PATCH status voided와 같다: 없음 404 → 이미 되돌림 → UNDO_BLOCKED(대상 아님 → 바뀜 → 기한). */
export function undoAutoApplied(
  database: DatabaseService, appointments: AppointmentM1Service, shopId: string, undoId: string, request: WriteRequest, response: WriteResponse,
) {
  return idempotentWrite(database, shopId, request, response, 200, async (client): Promise<UndoResult> => {
    if (!UUID.test(undoId) || undoId.length !== 36) throw undoNotFound();
    if (request.body !== undefined && request.body !== null && !(typeof request.body === 'object' && Object.keys(request.body).length === 0)) {
      throw invalid([{ field: '', code: 'NOT_ALLOWED' }]);
    }
    const { rows: [target] } = await client.query<{ version: number; status: string; naver: boolean }>(`
      SELECT version, status, created_source = 'naver' AS naver FROM crm.appointment
       WHERE shop_id = $1 AND id = $2 AND auto_applied_at IS NOT NULL`, [shopId, undoId]);
    if (!target) throw undoNotFound();
    if (target.status === 'voided') throw blocked('ALREADY_UNDONE');
    try {
      await appointments.revertAutoApplied(client, shopId, undoId, target.version, settleBookingSmsOnRevert);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNDO_BLOCKED') throw blocked((error.details as { reason: Reason }).reason);
      throw error;
    }
    // 손님 묻기 카드는 예약이 사라졌으니 닫는다(reverted).
    await client.query(`
      UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'reverted', resolved_at = clock_timestamp()
       WHERE shop_id = $1 AND kind = 'customer_link' AND appointment_id = $2 AND status = 'pending'`, [shopId, undoId]);
    return { undoId, outcome: 'undone', naverStillBooked: target.naver };
  });
}

type Reason = 'TARGET_CHANGED' | 'SMS_CLAIMED' | 'ALREADY_UNDONE' | 'NOT_REVERTIBLE' | 'EXPIRED';
const MESSAGE: Record<Reason, string> = {
  TARGET_CHANGED: '그사이 내용이 바뀌어 되돌릴 수 없어요.',
  SMS_CLAIMED: '문자가 이미 나가 되돌릴 수 없어요.',
  ALREADY_UNDONE: '이미 되돌렸어요.',
  NOT_REVERTIBLE: '되돌릴 수 있는 예약이 아니에요.',
  EXPIRED: '되돌릴 수 있는 시간(24시간)이 지났어요.',
};
function blocked(reason: Reason) { return new ApiError(409, 'UNDO_BLOCKED', MESSAGE[reason], { reason }); }
function undoNotFound() { return new ApiError(404, 'NOT_FOUND', '되돌릴 기록을 찾을 수 없습니다.'); }

function readSince(raw: string | string[] | undefined): Date {
  const floor = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  if (raw === undefined) return floor;
  const at = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) ? new Date(raw) : null;
  if (!at || !Number.isFinite(at.getTime())) throw invalid([{ field: 'since', code: 'INVALID_VALUE' }]);
  // 7일보다 앞은 주지 않는다.
  return at < floor ? floor : at;
}
