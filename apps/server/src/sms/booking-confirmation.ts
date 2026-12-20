import type { ConfirmationSmsPlan } from '@bv/contracts';
import { normalizePhone } from '@bv/customers';
import { DEFAULT_SMS_TEMPLATES, renderSmsTemplate, type RenderedSms } from '@bv/sms';
import type { PoolClient } from 'pg';
import { recordActionLog } from '../common/action-log';
import { quietHoursNextMorning } from './pre-visit-schedule';

// J2 등록 확정 문자(M7-F1, S5-R1·R4·R7, M7-R4, 부록 91.1). 예약 카드 수락·손 입력 저장과 같은 트랜잭션에서 부른다.
// 1. 원장이 끄면(sendConfirmation=false) 만들지 않는다. 번호 없음·잘못된 번호·유선·수신 거부·원장 연락 번호 없음도 만들지 않는다.
// 2. 보낼 때 = 지금(원장 음성 바로 반영이면 반영 + 10분, D-35). 밤(21:00~08:00)이면 다음 08:00(S5-R4).
// 3. 그 사이 예약이 시작하거나, 같은 예약의 사전 안내가 보낼 때부터 30분 안에 나가면 건너뛰고 이유를 남긴다(M7-R4, D-115).
// 발송은 사전 안내와 같은 워커가 한다(sms-dispatch.ts). 번호당 하루 4통에는 세지 않고 매장 하루 100통에는 센다(M7-R5).
// 변경 확정 문자(planBookingChange, M7-R10·D-79)도 같은 규칙이다. 예약을 옮길 때마다 한 통(예약 판마다 operation_key 하나)이고,
// 옛 시각으로 잡힌 안 나간 변경·등록 확정 문자는 발송 워커가 "예약 시각이 다르다"로 취소한다.

export interface BookingConfirmationOptions {
  /** 원장의 확정 문자 스위치(M7-F2, 기본 켜짐). */
  send: boolean;
  /** 카드 수락에서 손님 이름을 [비우기]로 확인했다 — "{고객 이름}님, "을 빼고 보낸다(부록 91.1 빈 칸 표). */
  omitCustomerName?: boolean;
  /** 원장 음성으로 바로 반영된 예약이면 반영 시각(D-35). */
  aiAppliedAt?: Date | null;
  now?: Date;
}

export interface ConfirmationInputs {
  version: number;
  customer_id: string;
  customer_name: string;
  phone: string | null;
  active: boolean;
  sms_opt_out: boolean;
  start_at: Date;
  status: string;
  timezone: string;
  shop_name: string;
  shop_location: string;
  menu_name: string | null;
  owner_contact_phone: string | null;
  template_body: string | null;
}

const PRE_VISIT_GAP_MS = 30 * 60_000;
const AI_DELAY_MS = 10 * 60_000;

type ConfirmationKind = {
  kind: 'booking_confirmed' | 'booking_changed';
  slot: 'confirm_booking' | 'confirm_change';
  eventType: 'booking_confirmation' | 'booking_change_confirmation';
  /** 한 통을 가르는 열쇠. 등록은 예약마다 하나, 변경은 예약 판(version)마다 하나. */
  operationKey: (appointmentId: string, version: number) => string;
};
const BOOKING: ConfirmationKind = {
  kind: 'booking_confirmed', slot: 'confirm_booking', eventType: 'booking_confirmation',
  operationKey: (id) => `booking_confirmed_${id}`,
};
const CHANGE: ConfirmationKind = {
  kind: 'booking_changed', slot: 'confirm_change', eventType: 'booking_change_confirmation',
  operationKey: (id, version) => `booking_changed_${id}_v${version}`,
};

/** 매장 쓰기 잠금 안, 예약을 저장한 트랜잭션에서 부른다. 같은 예약에 두 번 불러도 한 통이다. */
export function planBookingConfirmation(
  client: PoolClient, shopId: string, appointmentId: string, options: BookingConfirmationOptions,
): Promise<ConfirmationSmsPlan> {
  return plan(client, shopId, appointmentId, options, BOOKING);
}

/**
 * 변경 확정 문자(M7-R10). 예약 시각을 바꾼 트랜잭션에서, 바꾼 뒤(새 시각·새 판)에 부른다 — 사전 안내도 먼저 맞춘다.
 * 손으로 옮길 때 원장이 고르고(D-79), 변경 카드 수락 때도 끌 수 있다(D-160). 같은 판에 두 번 불러도 한 통이다.
 */
export function planBookingChange(
  client: PoolClient, shopId: string, appointmentId: string, options: BookingConfirmationOptions,
): Promise<ConfirmationSmsPlan> {
  return plan(client, shopId, appointmentId, options, CHANGE);
}

/**
 * 예약 시각을 옮긴 트랜잭션에서, 새 변경 문자를 잡기 전에 부른다. 아직 안 나간(scheduled) 이전 변경 문자를 모두 취소한다.
 * 발송 워커는 "예약 시각이 문자 시각과 같은가"만 보므로, A→B→A로 되돌리면 처음 A 문자가 다시 살아나 두 번 나간다(#277 리뷰).
 * 스위치를 끄거나 안 보낸 이동이어도 취소한다 — 원장이 마지막에 고른 대로만 나가게.
 */
export async function cancelPendingBookingChanges(client: PoolClient, shopId: string, appointmentId: string): Promise<void> {
  await client.query(`
    UPDATE crm.sms_messages SET status = 'cancelled'
     WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'booking_changed' AND status = 'scheduled'`,
  [shopId, appointmentId]);
}

async function plan(
  client: PoolClient, shopId: string, appointmentId: string, options: BookingConfirmationOptions, spec: ConfirmationKind,
): Promise<ConfirmationSmsPlan> {
  const now = options.now ?? new Date();
  // 만들었든 건너뛰었든 이유를 행동 기록에 남긴다(M7-R4). trace는 예약 id — 발송 기록은 문자 id로 이어진다.
  const skip = async (reason: NonNullable<ConfirmationSmsPlan['reason']>): Promise<ConfirmationSmsPlan> => {
    await recordActionLog(client, shopId, appointmentId, { eventType: spec.eventType, resultCode: 'skipped' }, null, reason);
    return { willSend: false, reason, scheduledAt: null };
  };
  if (!options.send) return skip('turned_off');
  const input = await readConfirmationInputs(client, shopId, appointmentId, spec.slot);
  if (!input || input.status !== 'scheduled') throw new Error('booking confirmation needs a scheduled appointment');
  if (!input.phone) return skip('missing_phone');
  const phone = normalizePhone(input.phone);
  if (!phone.ok) return skip('invalid_phone');
  if (phone.kind !== 'mobile') return skip('landline');
  if (!input.active || input.sms_opt_out) return skip('opted_out');
  if (!input.owner_contact_phone) return skip('missing_owner_phone');
  const message = renderConfirmation(input, options.omitCustomerName === true, spec.slot);
  // 원장 번호는 위에서 걸렀다. 여기서 못 그리면 이름·매장 이름에 문자로 못 보내는 글자(이모지 등)가 있는 경우다(#254 리뷰).
  if (!message) return skip('unsendable_text');

  const operationKey = spec.operationKey(appointmentId, input.version);
  const earliest = options.aiAppliedAt ? new Date(Math.max(now.getTime(), options.aiAppliedAt.getTime() + AI_DELAY_MS)) : now;
  const morning = await quietHoursNextMorning(client, earliest, input.timezone);
  const sendAt = morning ?? earliest;
  const reason = sendAt >= input.start_at ? 'starts_before_send' as const
    : await preVisitSoon(client, shopId, appointmentId, sendAt) ? 'pre_visit_soon' as const : null;

  const inserted = await client.query(`
    INSERT INTO crm.sms_messages (shop_id, appointment_id, customer_id, operation_key, kind, status, scheduled_at,
      appointment_start_at, quiet_hour_adjusted, recipient_phone, rendered_body, byte_length, message_type, lms_title)
    VALUES ($1, $2, $3, $4, $14, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    ON CONFLICT DO NOTHING
    RETURNING id`,
  [shopId, appointmentId, input.customer_id, operationKey, reason ? 'skipped_last_minute' : 'scheduled',
    sendAt, input.start_at, morning !== null, phone.phone, message.body, message.byteLength, message.messageType,
    message.messageType === 'LMS' ? message.title : null, spec.kind]);
  // 이미 한 통이 있으면(다시 부름) 새 기록 없이 그 줄 상태로 답한다(#254 리뷰). 건너뛴 줄의 이유는 처음 기록에 있다.
  // 등록은 예약당 한 줄 색인(051)과 operation_key, 변경은 operation_key(shop_id, operation_key 유일)가 막는다.
  if (inserted.rowCount === 0) return existing(client, shopId, operationKey, now);
  if (reason) return skip(reason);
  await recordActionLog(client, shopId, appointmentId, { eventType: spec.eventType, resultCode: 'queued' });
  return { willSend: true, reason: null, scheduledAt: sendAt.getTime() > now.getTime() ? sendAt.toISOString() : null };
}

async function existing(client: PoolClient, shopId: string, operationKey: string, now: Date): Promise<ConfirmationSmsPlan> {
  const { rows: [row] } = await client.query<{ status: string; scheduled_at: Date }>(`
    SELECT status, scheduled_at FROM crm.sms_messages WHERE shop_id = $1 AND operation_key = $2`, [shopId, operationKey]);
  const willSend = row !== undefined && ['scheduled', 'sending', 'sent'].includes(row.status);
  return {
    willSend,
    reason: null,
    scheduledAt: willSend && row.status === 'scheduled' && row.scheduled_at.getTime() > now.getTime() ? row.scheduled_at.toISOString() : null,
  };
}

/** 같은 예약의 사전 안내가 보낼 때부터 30분 안에 나갈 예정인가(M7-R4, D-115 밤 임박 예약 포함). */
async function preVisitSoon(client: PoolClient, shopId: string, appointmentId: string, sendAt: Date): Promise<boolean> {
  const { rowCount } = await client.query(`
    SELECT 1 FROM crm.sms_messages
     WHERE shop_id = $1 AND appointment_id = $2 AND kind = 'pre_visit_auto' AND status = 'scheduled'
       AND scheduled_at >= $3::timestamptz AND scheduled_at < $3::timestamptz + make_interval(secs => $4 / 1000.0)`,
  [shopId, appointmentId, sendAt, PRE_VISIT_GAP_MS]);
  return (rowCount ?? 0) > 0;
}

/** 확정 문자 양식 칸. 취소(confirm_cancel)는 되돌리기 취소 문자 카드가 쓴다(booking-revert-sms-card.ts). */
export type ConfirmationSlot = ConfirmationKind['slot'] | 'confirm_cancel';

/** 매장 양식(없으면 기본 문구)으로 그린다. 원장 번호가 없거나 보낼 수 없는 글자가 있으면 null. */
export function renderConfirmation(input: ConfirmationInputs, omitCustomerName: boolean, slot: ConfirmationSlot): RenderedSms | null {
  const template = input.template_body ?? DEFAULT_SMS_TEMPLATES[slot];
  const body = omitCustomerName ? template.replaceAll('{고객 이름}님, ', '') : template;
  const values = {
    customerName: input.customer_name, shopName: input.shop_name, shopLocation: input.shop_location,
    appointmentStart: input.start_at, timezone: input.timezone, menuName: input.menu_name,
    ownerContactPhone: input.owner_contact_phone,
  };
  const rendered = renderSmsTemplate(slot, body, values);
  if (rendered.ok) return rendered.value;
  // ASSUMPTION: 원장이 고친 양식이 그릴 수 없으면 기본 문구로 보낸다(D-123과 같은 방향, PM 확인 전). 원장 번호가 없으면 기본 문구도 실패한다.
  const fallback = renderSmsTemplate(slot, omitCustomerName
    ? DEFAULT_SMS_TEMPLATES[slot].replaceAll('{고객 이름}님, ', '') : DEFAULT_SMS_TEMPLATES[slot], values);
  return fallback.ok ? fallback.value : null;
}

export async function readConfirmationInputs(
  client: PoolClient, shopId: string, appointmentId: string, slot: ConfirmationSlot,
): Promise<ConfirmationInputs | undefined> {
  const { rows: [input] } = await client.query<ConfirmationInputs>(`
    SELECT a.version, a.customer_id, a.start_at, a.status, a.menu_name_snapshot AS menu_name,
      c.name AS customer_name, c.phone, c.active, c.sms_opt_out, s.timezone, s.name AS shop_name,
      s.owner_contact_phone, template.body AS template_body,
      concat_ws(' ', nullif(btrim(s.location_text), ''), nullif(btrim(s.naver_place_url), '')) AS shop_location
    FROM crm.appointment a
    JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
    JOIN crm.shop s ON s.id = a.shop_id
    LEFT JOIN LATERAL (SELECT s.sms_templates->$3::text->>'body' AS body) template ON true
    WHERE a.shop_id = $1 AND a.id = $2`, [shopId, appointmentId, slot]);
  return input;
}
