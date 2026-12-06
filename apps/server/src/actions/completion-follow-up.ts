import type { CompletionResolveResult, ConfirmedDeduction, FillInRequest } from '@bv/contracts';
import { normalizePhone } from '@bv/customers';
import type { PoolClient } from 'pg';
import { versionConflict } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import { invalid, UUID, type CustomerService } from '../customers/customer.service';
import type { PostVisitResult } from './completion-approval';

const FIELDS = ['cardVersion', 'customerVersion', 'customerPhone', 'action'];

export function isFillInRequest(body: unknown): boolean {
  return body !== null && typeof body === 'object' && (body as Record<string, unknown>).action === 'submit_fill_in';
}

export function readFillInRequest(input: unknown): FillInRequest {
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) throw invalid([{ field: '', code: 'UNKNOWN_FIELD' }]);
  for (const field of ['cardVersion', 'customerVersion'] as const) {
    const value = body[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw invalid([{ field, code: value === undefined ? 'REQUIRED' : 'INVALID_VALUE' }]);
    }
  }
  const { customerPhone } = body;
  if (customerPhone !== undefined && typeof customerPhone !== 'string') throw invalid([{ field: 'customerPhone', code: 'INVALID_TYPE' }]);
  return {
    action: 'submit_fill_in', cardVersion: body.cardVersion as number, customerVersion: body.customerVersion as number,
    ...(customerPhone !== undefined && { customerPhone }),
  };
}

interface FollowUpCard {
  id: string; kind: string; status: string; version: number;
  customer_id: string; appointment_id: string; source_action_card_id: string;
  confirmed_deduction: ConfirmedDeduction | null; source_ok: boolean;
  follow_up_reason: string; source_sms_id: string | null;
}

export interface FollowUpDeps {
  customers: Pick<CustomerService, 'update'>;
  queuePostVisit(client: PoolClient, shopId: string, input: {
    appointmentId: string; cardId: string; deduction: ConfirmedDeduction;
  }): Promise<PostVisitResult>;
}

/**
 * S6-12 [빈칸 채우기] 카드 보완 발송(rev.3.1 §5.4-1 ⑤). 원래 완료 카드 승인 때 확정한 차감 스냅샷으로 사후 문자를 다시 만들어
 * 원래 완료 카드 이름으로 대기열에 올린다(회차 멱등키 post_visit_<예약>_<회차> 그대로 — 두 번 나가지 않는다).
 * 번호를 같이 보내면 고객 번호를 먼저 같은 트랜잭션에서 저장한다. 병합 선택 카드는 아직 처리하지 않는다(S2-15 이월).
 * 번호 변경 [다시 보내기](phone_changed) 카드도 같은 경로로 처리한다(requeueApproved).
 */
export async function resolveFollowUp(
  client: PoolClient, shopId: string, cardId: string, request: FillInRequest, deps: FollowUpDeps,
): Promise<CompletionResolveResult> {
  if (!UUID.test(cardId) || cardId.length !== 36) throw notFound();
  await lockShopWrites(client, shopId);
  const { rows: [card] } = await client.query<FollowUpCard>(`
    SELECT c.id, c.kind, c.status, c.version, c.customer_id, c.appointment_id, c.source_action_card_id, c.confirmed_deduction,
      c.follow_up_reason, c.source_sms_id,
      coalesce(src.kind = 'completion_cycle' AND src.status = 'resolved' AND a.status = 'completed'
        AND a.cycle_seq = c.cycle_seq AND a.customer_id = c.customer_id
        -- 그 회차 차감을 취소했으면(F02-a) 저장된 차감 값으로 문자를 보내지 않는다.
        AND NOT EXISTS (SELECT 1 FROM crm.wallet_entry w WHERE w.shop_id = c.shop_id AND w.appointment_id = c.appointment_id
          AND w.cycle_seq = c.cycle_seq AND w.label = 'deduct_cancel'), false) AS source_ok
    FROM crm.action_cards c
    LEFT JOIN crm.action_cards src ON src.shop_id = c.shop_id AND src.id = c.source_action_card_id
    JOIN crm.appointment_m1 a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
    WHERE c.shop_id = $1 AND c.id = $2 FOR UPDATE OF c`, [shopId, cardId]);
  if (!card) throw notFound();
  if (card.kind !== 'sms_follow_up') throw new ApiError(409, 'INVALID_TRANSITION', '이 카드는 지금 처리할 수 없습니다.');
  if (card.version !== request.cardVersion) throw versionConflict(card.version);
  if (card.status !== 'pending') throw new ApiError(409, 'INVALID_TRANSITION', '이 카드는 지금 처리할 수 없습니다.');
  const { rows: [customer] } = await client.query<{ version: number }>(
    'SELECT version FROM crm.customer WHERE shop_id = $1 AND id = $2 FOR UPDATE', [shopId, card.customer_id]);
  if (!customer || customer.version !== request.customerVersion) throw versionConflict(customer?.version ?? request.customerVersion);

  // 그사이 완료가 되돌려졌거나(회차가 바뀜) 예약이 다른 고객으로 바뀌었으면 보내지 않는다.
  const resend = card.follow_up_reason === 'phone_changed';
  // [다시 보내기]는 번호가 바뀌어 생긴 카드라 번호를 다시 받지 않는다 — 번호는 고객 화면에서 고친다(고치면 새 카드가 생긴다).
  if (resend && request.customerPhone !== undefined) throw invalid([{ field: 'customerPhone', code: 'NOT_ALLOWED' }]);
  if (!card.source_ok || (!resend && !card.confirmed_deduction)) {
    const cardVersion = await settle(client, shopId, card.id, 'failed');
    await log(client, shopId, card.id, 'target_changed');
    return { outcome: 'failed', reason: 'TARGET_CHANGED', cardStatus: 'failed', cardVersion };
  }
  if (request.customerPhone !== undefined) {
    await deps.customers.update(client, shopId, card.customer_id, { version: request.customerVersion, phone: request.customerPhone });
  }
  const sms = resend ? await requeueApproved(client, shopId, card)
    : await deps.queuePostVisit(client, shopId, {
      appointmentId: card.appointment_id, cardId: card.source_action_card_id, deduction: card.confirmed_deduction!,
    });
  const message: { status: PostVisitResult['outcome']; reason?: string } = { status: sms.outcome };
  if ('reason' in sms) message.reason = sms.reason;
  if (sms.outcome === 'needs_input') {
    await log(client, shopId, card.id, 'needs_input');
    return { outcome: 'follow_up', cardStatus: 'pending', cardVersion: card.version, message };
  }
  // ASSUMPTION: 수신 거부·유선번호(skipped)도 더 채울 것이 없으니 카드를 닫고 사유만 돌려준다.
  const cardVersion = await settle(client, shopId, card.id, 'resolved');
  await log(client, shopId, card.id, sms.outcome);
  return { outcome: 'follow_up', cardStatus: 'resolved', cardVersion, message };
}

/**
 * S2-14 [다시 보내기]: 번호 변경으로 취소된 승인 사후 문자의 본문을 그대로 지금 번호로 다시 대기열에 올린다.
 * 원장이 이미 승인한 문장이라 다시 렌더링하지 않는다. 카드 이름으로 쌓아 발송 워커가 이 카드의 승인 상태로 확인한다.
 */
async function requeueApproved(client: PoolClient, shopId: string, card: FollowUpCard): Promise<PostVisitResult> {
  const { rows: [row] } = await client.query<{ phone: string | null; active: boolean; sms_opt_out: boolean }>(
    'SELECT phone, active, sms_opt_out FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopId, card.customer_id]);
  if (row!.sms_opt_out) return { outcome: 'skipped', reason: 'opted_out' };
  if (!row!.active) return { outcome: 'skipped', reason: 'inactive_customer' };
  if (!row!.phone) return { outcome: 'needs_input', reason: 'missing_phone' };
  const phone = normalizePhone(row!.phone);
  if (!phone.ok) return { outcome: 'needs_input', reason: 'invalid_phone' };
  if (phone.kind !== 'mobile') return { outcome: 'skipped', reason: 'landline' };
  const { rows: [created] } = await client.query<{ id: string }>(`
    INSERT INTO crm.sms_messages (shop_id, customer_id, appointment_id, action_card_id, operation_key, kind, status, scheduled_at,
      recipient_phone, rendered_body, byte_length, message_type, lms_title)
    SELECT m.shop_id, $3, $4, $5::uuid, 'post_visit_resend_' || $5::text, 'post_visit_approved', 'queued', clock_timestamp(),
      $6, m.rendered_body, m.byte_length, m.message_type, m.lms_title
    FROM crm.sms_messages m WHERE m.shop_id = $1 AND m.id = $2
    ON CONFLICT (shop_id, operation_key) DO NOTHING RETURNING id`,
  [shopId, card.source_sms_id, card.customer_id, card.appointment_id, card.id, phone.phone]);
  return created ? { outcome: 'queued', messageId: created.id } : { outcome: 'already_queued' };
}

async function settle(client: PoolClient, shopId: string, id: string, status: 'resolved' | 'failed'): Promise<number> {
  const { rows: [row] } = await client.query<{ version: number }>(`
    UPDATE crm.action_cards SET status = $3, resolved_at = clock_timestamp(), failure_reason = $4
    WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`,
  [shopId, id, status, status === 'failed' ? 'target_changed' : null]);
  if (!row) throw new ApiError(409, 'INVALID_TRANSITION', '이 카드는 지금 처리할 수 없습니다.');
  return row.version;
}

async function log(client: PoolClient, shopId: string, cardId: string, result: string) {
  await client.query("INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code) VALUES ($1, $2, 'follow_up_fill_in', $3)",
    [shopId, cardId, result]);
}

function notFound() { return new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없습니다.'); }
