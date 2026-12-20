import type { CancelSmsCard, ConfirmationSmsPlan } from '@bv/contracts';
import { normalizePhone } from '@bv/customers';
import type { PoolClient } from 'pg';
import { recordActionLog } from '../common/action-log';
import { readConfirmationInputs, renderConfirmation, type ConfirmationInputs } from './booking-confirmation';
import { quietHoursNextMorning } from './pre-visit-schedule';

// 되돌리기 취소 문자 카드(D-143·D-144, M7-R15·ST-M7-37·AC-M7-14). Tier 3 — 취소 문자는 원장이 카드를 수락한 뒤에만 대기 줄에 들어간다.
// 1. 만들기: 24시간 되돌리기 트랜잭션(매장 쓰기 잠금, 예약은 이미 voided)에서 확정·변경·사전 안내 문자가 한 통이라도 나갔으면 한 장.
//    본문은 이때 그린다(부록 91.1 확정(취소), 매장 양식이 있으면 그것) — 원장이 카드에서 본 글 그대로 나간다.
//    예약이 이미 시작했거나(만들자마자 만료, D-144) 지금 손님 번호로 보낼 수 없거나 문구를 못 그리면(원장 연락 번호 없음 등) 만들지 않는다.
// 2. 수락: 손님 번호·수신 거부를 다시 보고, 보낼 때 = 지금(밤이면 다음 08:00, D-160). 그때 예약이 시작했으면 보내지 않는다.
//    예약 하나에 취소 문자는 한 통(operation_key + 073 유일 색인). 못 보내도 수락이고 이유는 confirmationSms.reason.

/** action_cards.payload 모양(073 kind_payload_check가 smsText·sentMessageIds를 본다). */
export interface RevertSmsPayload {
  kind: 'booking_revert_sms';
  smsText: string;
  byteLength: number;
  messageType: 'SMS' | 'LMS';
  lmsTitle: string | null;
  /** 되돌릴 때 이미 나갔거나 나가는 중이던 원래 문자. */
  sentMessageIds: string[];
}

type SkipReason = NonNullable<ConfirmationSmsPlan['reason']>;

/** 지금 손님 번호로 보낼 수 없는 이유. 확정 문자(booking-confirmation)와 같은 순서. */
function recipientProblem(input: ConfirmationInputs): SkipReason | null {
  if (!input.phone) return 'missing_phone';
  const phone = normalizePhone(input.phone);
  if (!phone.ok) return 'invalid_phone';
  if (phone.kind !== 'mobile') return 'landline';
  if (!input.active || input.sms_opt_out) return 'opted_out';
  return null;
}

/** 되돌리기 트랜잭션에서 부른다. 만들었거나 이미 있으면 카드 id, 만들 수 없으면 null(원장이 직접 알린다). */
export async function createRevertSmsCard(
  client: PoolClient, shopId: string, appointmentId: string, sentMessageIds: readonly string[], now = new Date(),
): Promise<string | null> {
  if (sentMessageIds.length === 0) return null;
  const input = await readConfirmationInputs(client, shopId, appointmentId, 'confirm_cancel');
  if (!input || input.status !== 'voided' || input.start_at.getTime() <= now.getTime()) return null;
  if (recipientProblem(input)) return null;
  const message = renderConfirmation(input, false, 'confirm_cancel');
  if (!message) return null;
  const payload: RevertSmsPayload = {
    kind: 'booking_revert_sms', smsText: message.body, byteLength: message.byteLength, messageType: message.messageType,
    lmsTitle: message.messageType === 'LMS' ? message.title : null, sentMessageIds: [...sentMessageIds],
  };
  // 예약 하나에 한 장(058·062 action_cards_one_per_cycle). voided는 끝 상태라 사실상 한 번이다.
  const { rows: [inserted] } = await client.query<{ id: string }>(`
    INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, kind, payload, expires_at, priority_rank, available_at)
    VALUES ($1, $2, $3, $4, 'booking_revert_sms', $5, $6, 0, clock_timestamp())
    ON CONFLICT DO NOTHING RETURNING id`,
  [shopId, input.customer_id, appointmentId, input.version, payload, input.start_at]);
  if (inserted) return inserted.id;
  const { rows: [existing] } = await client.query<{ id: string }>(
    "SELECT id FROM crm.action_cards WHERE shop_id = $1 AND kind = 'booking_revert_sms' AND appointment_id = $2", [shopId, appointmentId]);
  return existing?.id ?? null;
}

/** 수락 트랜잭션(카드를 잠근 뒤)에서 부른다. 취소 문자 한 줄을 대기 줄에 넣거나, 넣지 않은 이유를 돌려준다. */
export async function queueRevertCancelSms(
  client: PoolClient, shopId: string, appointmentId: string, payload: RevertSmsPayload, now = new Date(),
): Promise<ConfirmationSmsPlan> {
  const skip = async (reason: SkipReason): Promise<ConfirmationSmsPlan> => {
    await recordActionLog(client, shopId, appointmentId, { eventType: 'booking_cancel_confirmation', resultCode: 'skipped' }, null, reason);
    return { willSend: false, reason, scheduledAt: null };
  };
  // ASSUMPTION(D-143): 나간 줄 알았던 원래 문자가 모두 실패·취소로 끝났으면 손님은 아무것도 받지 않았다 — 취소 문자도 보내지 않는다.
  // 결과 모름(unknown)·나가는 중(sending)은 나간 것으로 본다.
  const { rows: [{ delivered }] } = await client.query<{ delivered: number }>(`
    SELECT count(*)::int AS delivered FROM crm.sms_messages
     WHERE shop_id = $1 AND id = ANY($2::uuid[]) AND status IN ('sending', 'sent', 'unknown')`, [shopId, payload.sentMessageIds]);
  if (delivered === 0) return skip('original_not_sent');
  const input = await readConfirmationInputs(client, shopId, appointmentId, 'confirm_cancel');
  if (!input || input.status !== 'voided') throw new Error('revert sms card needs a voided appointment');
  const problem = recipientProblem(input);
  if (problem) return skip(problem);
  const phone = normalizePhone(input.phone!);
  if (!phone.ok) return skip('invalid_phone');
  const morning = await quietHoursNextMorning(client, now, input.timezone);
  const sendAt = morning ?? now;
  if (sendAt.getTime() >= input.start_at.getTime()) return skip('starts_before_send');

  const operationKey = `booking_cancelled_${appointmentId}`;
  const inserted = await client.query(`
    INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
      appointment_start_at, quiet_hour_adjusted, recipient_phone, rendered_body, byte_length, message_type, lms_title)
    VALUES ($1, $2, $3, $4, 'booking_cancelled', 'scheduled', $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT DO NOTHING RETURNING id`,
  [shopId, appointmentId, input.customer_id, operationKey, sendAt, input.start_at, morning !== null, phone.phone,
    payload.smsText, payload.byteLength, payload.messageType, payload.lmsTitle]);
  if (inserted.rowCount === 0) {
    // 같은 예약에 이미 한 통이 있다(카드는 한 번만 수락되므로 드물다). 새 줄 없이 그 줄 상태로 답한다.
    const { rows: [row] } = await client.query<{ status: string; scheduled_at: Date }>(
      "SELECT status, scheduled_at FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_cancelled'",
      [shopId, appointmentId]);
    const willSend = row !== undefined && ['scheduled', 'sending', 'sent'].includes(row.status);
    return { willSend, reason: null, scheduledAt: willSend && row!.status === 'scheduled' && row!.scheduled_at > now ? row!.scheduled_at.toISOString() : null };
  }
  await recordActionLog(client, shopId, appointmentId, { eventType: 'booking_cancel_confirmation', resultCode: 'queued' });
  return { willSend: true, reason: null, scheduledAt: sendAt.getTime() > now.getTime() ? sendAt.toISOString() : null };
}

/** 홈 목록 한 장. 손님 이름·예약 시각은 목록이 지금 값으로 붙인다. */
export function toCancelSmsCard(row: {
  id: string; cardVersion: number; expiresAt: string; customerName: string | null; appointmentId: string | null;
  appointmentStartAt: string | null; payload: RevertSmsPayload;
}): CancelSmsCard {
  return {
    id: row.id, kind: 'booking_revert_sms', status: 'pending', cardVersion: row.cardVersion, expiresAt: row.expiresAt,
    customer: { name: row.customerName ?? '' }, appointment: { id: row.appointmentId!, startAt: row.appointmentStartAt! },
    smsText: row.payload.smsText,
  };
}
