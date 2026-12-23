import type {
  CardVersionRequest, CompletionAction, CompletionDeduction, DismissedCompletionPage, DismissingResult, DismissRequest,
  UndismissResult,
} from '@bv/contracts';
import type { PoolClient } from 'pg';
import { versionConflict } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { recordCardOutcome, undoCardDismissal } from '../common/card-outcome';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { decodeCursor, parseLimit, toPage } from '../common/pagination';
import { lockShopWrites } from '../common/shop-lock';
import type { SourceChannel } from '../common/source-channel';
import { initialDeduction } from '../completion/promotion';
import { invalid, UUID } from '../customers/customer.service';
import type { DatabaseService } from '../database.service';

/*
 * S10 완료 카드 치우기(웹 [보류]·앱 좌 슬라이드 공용), 3초 실행 취소, 보류 목록, 다시 열기.
 * pending → dismissing(undo_until = 잠금 뒤 DB 시각 + 3초) → dismissed(user). 확정은 1분 틱(finalizeExpiredDismissals)이 하고,
 * 그 전에도 기한이 지난 dismissing은 보류로 취급한다(읽을 때 기한 해석, D3). 전이 규칙은 023 트리거가 한 번 더 막는다.
 *
 * A7 홈 카드(등록·문의·변경·취소)도 같은 치우기를 쓴다(058이 모든 종류에 열어 둠, AC-CRD-7). 원장이 누른 이유
 * (already_handled·wrong_content·not_booking, #111-5)는 owner_dismiss_reason에, 결과(dismissed)는 치우기를 시작할 때 남기고
 * 3초 안에 실행 취소하면 지운다(ST-M12-8). 보류 목록·다시 열기는 지금처럼 완료 카드만.
 * ASSUMPTION: 이유는 홈 카드에서만 받고 빼도 된다(옛 화면). "이미 처리함 → 캘린더에 넣기"는 화면이 수락(sendConfirmation false)으로 한다.
 */
const HOME_KINDS = ['booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'booking_revert_sms', 'follow_up'];
const DISMISS_REASONS = ['already_handled', 'wrong_content', 'not_booking'] as const;
type OwnerDismissReason = (typeof DISMISS_REASONS)[number];

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const ORIGINAL_RANK = { pass: 1, prepaid: 2, skipped: 3 } as const;

interface LockedCard {
  id: string; kind: string; status: string; dismissReason: string | null; version: number; expired: boolean | null;
  customerId: string; appointmentId: string; cycleSeq: number; contactId: string | null; contactChannel: SourceChannel | null;
}
const isHome = (card: LockedCard) => card.kind !== 'completion_cycle';

export function dismiss(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest, response: WriteResponse) {
  return idempotentWrite(database, shopId, request, response, 200, (client) => startDismissal(client, shopId, cardId, readDismiss(request.body)));
}

export function undismiss(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest, response: WriteResponse) {
  return idempotentWrite(database, shopId, request, response, 200, (client) => undoDismissal(client, shopId, cardId, readCardVersion(request.body)));
}

export function reopen(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest, response: WriteResponse) {
  return idempotentWrite(database, shopId, request, response, 200, (client) => reopenDismissed(client, shopId, cardId, readCardVersion(request.body)));
}

export async function startDismissal(
  client: PoolClient, shopId: string, cardId: string, request: DismissRequest & { reason?: OwnerDismissReason },
): Promise<DismissingResult> {
  const card = await lockCard(client, shopId, cardId, true);
  if (card.version !== request.cardVersion) throw versionConflict(card.version);
  if (card.status !== 'pending') throw invalidTransition('NOT_PENDING');
  if (request.reason !== undefined && !isHome(card)) throw invalid([{ field: 'reason', code: 'NOT_ALLOWED' }]);
  const { rows: [updated] } = await client.query<{ cardVersion: number; undoUntil: string }>(`
    UPDATE crm.action_cards SET status = 'dismissing', undo_until = clock_timestamp() + interval '3 seconds', owner_dismiss_reason = $3
     WHERE shop_id = $1 AND id = $2 AND status = 'pending'
    RETURNING version AS "cardVersion", to_char(undo_until AT TIME ZONE 'UTC', ${ISO}) AS "undoUntil"`, [shopId, card.id, request.reason ?? null]);
  // 후속 조치는 수락 숫자에 넣지 않는다(058 7) — 치워도 결과 기록이 없다. 네이버 후속 조치를 치우면 보류 문자는 버려진다(D-178·D-186).
  if (isHome(card) && card.kind !== 'follow_up') {
    await recordCardOutcome(client, shopId, {
      cardId: card.id, cardKind: card.kind === 'booking_registration' ? 'booking' : card.kind as 'inquiry' | 'booking_change' | 'booking_cancel' | 'booking_revert_sms',
      outcome: 'dismissed', actor: 'owner',
      ...(card.contactId === null || card.contactChannel === null ? {} : { contactId: card.contactId, channel: card.contactChannel }),
    });
  }
  await log(client, shopId, card.id, 'started');
  return { status: 'dismissing', undoUntil: updated!.undoUntil, cardVersion: updated!.cardVersion };
}

export async function undoDismissal(client: PoolClient, shopId: string, cardId: string, request: CardVersionRequest): Promise<UndismissResult> {
  const card = await lockCard(client, shopId, cardId, true);
  if (isSameDismissal(card, request.cardVersion) && (card.status === 'dismissed' || card.expired)) throw undoExpired();
  if (card.version !== request.cardVersion) throw versionConflict(card.version);
  if (card.status !== 'dismissing') throw invalidTransition('NOT_DISMISSED');
  let updated: { cardVersion: number } | undefined;
  try {
    ({ rows: [updated] } = await client.query<{ cardVersion: number }>(`
      UPDATE crm.action_cards SET status = 'pending', undo_until = NULL, owner_dismiss_reason = NULL
       WHERE shop_id = $1 AND id = $2 AND status = 'dismissing' AND undo_until >= clock_timestamp()
      RETURNING version AS "cardVersion"`, [shopId, card.id]));
  } catch (error) {
    // 기한 정각 직후에 023 트리거가 막은 경우. 트랜잭션은 어차피 롤백된다.
    if ((error as { code?: string }).code === '23514') throw undoExpired();
    throw error;
  }
  if (!updated) throw undoExpired();
  if (isHome(card)) await undoCardDismissal(client, shopId, card.id);
  await log(client, shopId, card.id, 'undone');
  return { status: 'pending', cardVersion: updated.cardVersion };
}

export async function reopenDismissed(client: PoolClient, shopId: string, cardId: string, request: CardVersionRequest): Promise<CompletionAction> {
  const card = await lockCard(client, shopId, cardId);
  const dismissedByUser = (card.status === 'dismissed' && card.dismissReason === 'user') || (card.status === 'dismissing' && card.expired);
  if (!isSameDismissal(card, request.cardVersion)) throw versionConflict(card.version);
  if (!dismissedByUser) throw invalidTransition('NOT_DISMISSED');

  const { rows: [appointment] } = await client.query<{ version: number; menuId: string | null; reopenable: boolean }>(`
    SELECT version, menu_id AS "menuId", (status = 'scheduled' AND customer_id = $3 AND cycle_seq = $4) AS reopenable
      FROM crm.appointment WHERE shop_id = $1 AND id = $2 FOR UPDATE`, [shopId, card.appointmentId, card.customerId, card.cycleSeq]);
  if (!appointment?.reopenable) throw invalidTransition('APPOINTMENT_NOT_SCHEDULED');
  const { rows: [active] } = await client.query(`
    SELECT 1 FROM crm.action_cards WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'completion_cycle'
       AND status IN ('pending', 'dismissing') AND id <> $3`, [shopId, card.appointmentId, card.id]);
  if (active) throw invalidTransition('ACTIVE_CARD_EXISTS');

  if (card.status === 'dismissing') await settleDismissals(client, shopId, card.id);
  const deduction = await initialDeduction(client, shopId, { customerId: card.customerId, menuId: appointment.menuId });
  // 예약 스냅샷 칸은 023 트리거가 다시 열 때 현재 예약 값으로 채운다. 최초 차감안은 최신 지갑으로 다시 계산한다.
  await client.query(`
    UPDATE crm.action_cards
       SET status = 'pending', dismiss_reason = NULL, resolved_at = NULL, undo_until = NULL,
           appointment_version = $3, initial_deduction = $4::jsonb
     WHERE shop_id = $1 AND id = $2 AND status = 'dismissed' AND dismiss_reason = 'user'`,
  [shopId, card.id, appointment.version, JSON.stringify(deduction)]);
  await log(client, shopId, card.id, 'reopened');
  return readPendingCard(client, shopId, card.id);
}

/** 1분 틱(매장 트랜잭션·쓰기 잠금 안)에서 기한 지난 치우기를 dismissed(user)로 확정한다. 확정 시각은 기한 그대로 둔다. */
export async function finalizeExpiredDismissals(client: PoolClient, shopId: string): Promise<number> {
  return settleDismissals(client, shopId, null);
}

async function settleDismissals(client: PoolClient, shopId: string, cardId: string | null): Promise<number> {
  const { rows } = await client.query<{ id: string }>(`
    UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'user', resolved_at = undo_until
     WHERE shop_id = $1 AND status = 'dismissing' AND undo_until < clock_timestamp() AND ($2::uuid IS NULL OR id = $2)
    RETURNING id`, [shopId, cardId]);
  for (const { id } of rows) await log(client, shopId, id, 'finalized');
  return rows.length;
}

export async function listDismissedCompletions(
  client: PoolClient, shopId: string, query: Record<string, string | string[] | undefined>,
): Promise<DismissedCompletionPage> {
  const limit = parseLimit(query.limit);
  const cursor = readDismissedCursor(query.cursor);
  const { rows } = await client.query<DismissedCompletionPage['items'][number]>(`
    SELECT c.id, 'completion_cycle' AS kind, 'dismissed' AS status, 'user' AS "dismissReason",
      to_char(coalesce(c.resolved_at, c.undo_until) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "dismissedAt",
      c.appointment_id AS "appointmentId", c.version AS "cardVersion", u.name AS "customerName", a.menu_name_snapshot AS "menuName",
      to_char(c.appointment_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appointmentStartAt"
    FROM crm.action_cards c
    JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
    JOIN crm.appointment a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
    WHERE c.shop_id = $1 AND c.kind = 'completion_cycle'
      AND ((c.status = 'dismissed' AND c.dismiss_reason = 'user') OR (c.status = 'dismissing' AND c.undo_until < clock_timestamp()))
      AND ($2::timestamptz IS NULL OR (coalesce(c.resolved_at, c.undo_until) < $2
        OR (coalesce(c.resolved_at, c.undo_until) = $2 AND c.id > $3::uuid)))
    ORDER BY coalesce(c.resolved_at, c.undo_until) DESC, c.id ASC LIMIT $4`,
  [shopId, cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  return toPage(rows, limit, ({ dismissedAt, id }) => ({ v: `dismissed|${dismissedAt}`, id }));
}

function readDismissedCursor(raw: string | string[] | undefined) {
  const cursor = decodeCursor(raw);
  if (!cursor) return null;
  const at = typeof cursor.v === 'string' && /^dismissed\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)$/.exec(cursor.v)?.[1];
  if (at && UUID.test(cursor.id) && cursor.id.length === 36 && Number.isFinite(Date.parse(at.slice(0, -4) + 'Z'))) return { at, id: cursor.id };
  throw new ApiError(400, 'INVALID_CURSOR', '다음 목록을 찾지 못했어요. 목록을 새로 불러와 주세요.');
}

/** home: 치우기·실행 취소는 홈 카드도 받는다(A7). 보류 목록·다시 열기는 완료 카드만. */
async function lockCard(client: PoolClient, shopId: string, cardId: string, home = false): Promise<LockedCard> {
  if (!UUID.test(cardId) || cardId.length !== 36) throw cardNotFound();
  await lockShopWrites(client, shopId);
  const { rows: [card] } = await client.query<LockedCard>(`
    SELECT a.id, a.kind, a.status, a.dismiss_reason AS "dismissReason", a.version, a.undo_until < clock_timestamp() AS expired,
      a.customer_id AS "customerId", a.appointment_id AS "appointmentId", a.cycle_seq AS "cycleSeq",
      a.contact_id AS "contactId", (SELECT c.channel FROM crm.inbound_contact c WHERE c.shop_id = a.shop_id AND c.id = a.contact_id) AS "contactChannel"
      FROM crm.action_cards a
     WHERE a.shop_id = $1 AND a.id = $2 AND (a.kind = 'completion_cycle' OR ($3 AND a.kind = ANY($4::text[]))) FOR UPDATE OF a`,
  [shopId, cardId, home, HOME_KINDS]);
  if (!card) throw cardNotFound();
  return card;
}

/** 확정(dismissing → dismissed)은 버전을 1 올린다. 확정만 지난 카드는 치우기 응답·보류 목록의 버전을 그대로 받는다. */
function isSameDismissal(card: LockedCard, version: number) {
  if (card.version === version) return true;
  return card.status === 'dismissed' && card.dismissReason === 'user' && card.version === version + 1;
}

async function readPendingCard(client: PoolClient, shopId: string, cardId: string): Promise<CompletionAction> {
  const { rows: [row] } = await client.query<Omit<CompletionAction, 'kind' | 'status' | 'deduction' | 'warnings'> & { initialDeduction: CompletionDeduction }>(`
    SELECT c.id, c.appointment_id AS "appointmentId", c.customer_id AS "customerId", c.version AS "cardVersion",
      u.version AS "customerVersion", c.priority_rank AS "priorityRank", u.name AS "customerName", a.menu_name_snapshot AS "menuName",
      to_char(c.appointment_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appointmentStartAt",
      c.initial_deduction AS "initialDeduction"
    FROM crm.action_cards c
    JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
    JOIN crm.appointment a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
    WHERE c.shop_id = $1 AND c.id = $2`, [shopId, cardId]);
  const { initialDeduction: { instrument, quantity, passId }, ...card } = row!;
  return { ...card, kind: 'completion_cycle', status: 'pending', warnings: [],
    deduction: { instrument, quantity, rank: ORIGINAL_RANK[instrument], ...(passId && { passId }) } };
}

function readDismiss(input: unknown): DismissRequest & { reason?: OwnerDismissReason } {
  const body = readBody(input, ['mode', 'cardVersion', 'reason']);
  if (body.mode !== 'soft') throw invalid([{ field: 'mode', code: 'INVALID_VALUE' }]);
  if (body.reason !== undefined && !DISMISS_REASONS.includes(body.reason as OwnerDismissReason)) {
    throw invalid([{ field: 'reason', code: 'INVALID_VALUE' }]);
  }
  return { mode: 'soft', cardVersion: readVersion(body.cardVersion), ...(body.reason !== undefined && { reason: body.reason as OwnerDismissReason }) };
}

function readCardVersion(input: unknown): CardVersionRequest {
  return { cardVersion: readVersion(readBody(input, ['cardVersion']).cardVersion) };
}

function readBody(input: unknown, fields: string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid([{ field: '', code: 'INVALID_TYPE' }]);
  const unknown = Object.keys(input).filter((key) => !fields.includes(key));
  if (unknown.length) throw invalid(unknown.map((field) => ({ field, code: 'UNKNOWN_FIELD' })));
  return input as Record<string, unknown>;
}

function readVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid([{ field: 'cardVersion', code: 'INVALID_VALUE' }]);
  return value as number;
}

async function log(client: PoolClient, shopId: string, cardId: string, result: 'started' | 'undone' | 'finalized' | 'reopened') {
  await client.query("INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code) VALUES ($1, $2, 'completion_dismiss', $3)",
    [shopId, cardId, result]);
}

function cardNotFound() { return new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없습니다.'); }
function undoExpired() { return new ApiError(409, 'UNDO_EXPIRED', '이미 치웠어요'); }
function invalidTransition(reason: 'NOT_PENDING' | 'NOT_DISMISSED' | 'APPOINTMENT_NOT_SCHEDULED' | 'ACTIVE_CARD_EXISTS') {
  return new ApiError(409, 'INVALID_TRANSITION', '현재 상태에서는 할 수 없습니다. 목록을 새로 불러와 주세요.', reason === 'NOT_PENDING' ? {} : { reason });
}
