import type { PoolClient } from 'pg';
import type { SourceChannel } from './source-channel';

type ActionEvent =
  | { eventType: 'pre_visit_dispatch' | 'post_visit_dispatch' | 'booking_confirmed_dispatch' | 'booking_changed_dispatch' | 'booking_cancelled_dispatch'; resultCode: 'provider_halt' | 'quiet_hours' | 'rate_limited' | 'template_invalid' | 'owner_phone_missing' | 'accepted' | 'failed' | 'unknown' | 'retry_scheduled' }
  | { eventType: 'completion_promotion'; resultCode: 'skipped' | 'overdue' | 'created' | 'reopened' | 'rescheduled' | 'status_changed' }
  | { eventType: 'post_visit_queue'; resultCode: 'queued' | 'already_queued' | 'needs_input' | 'skipped' }
  | { eventType: 'completion_approval'; resultCode: 'approved' | 'target_changed' }
  | { eventType: 'completion_revert'; resultCode: 'reverted' }
  | { eventType: 'deduct_cancel'; resultCode: 'cancelled' }
  | { eventType: 'post_visit_cancel'; resultCode: 'phone_changed' | 'sms_opt_out' | 'appointment_reverted' | 'deduction_cancelled' }
  | { eventType: 'follow_up_card'; resultCode: 'created' | 'dismissed' }
  /** 번호 합치기(M6-R10). trace는 남는 고객 id, 카드가 바뀐 고객을 가리켜 닫혔으면 카드 id. */
  | { eventType: 'customer_merge'; resultCode: 'merged' | 'target_changed' }
  /** J2 등록 확정 문자를 만들었는지(queued) 건너뛰었는지(skipped, reason_code에 이유). trace는 예약 id. */
  | { eventType: 'booking_confirmation'; resultCode: 'queued' | 'skipped' }
  /** 변경 확정 문자(M7-R10, D-79): 같은 모양. */
  | { eventType: 'booking_change_confirmation'; resultCode: 'queued' | 'skipped' }
  /** 되돌리기 취소 문자(D-143): 카드 수락으로 만들었는지·건너뛰었는지. trace는 되돌린 예약 id. */
  | { eventType: 'booking_cancel_confirmation'; resultCode: 'queued' | 'skipped' };

/** Use the caller's shop-scoped transaction so the event rolls back with its action. */
export async function recordActionLog(
  client: PoolClient,
  shopId: string,
  traceId: string,
  { eventType, resultCode }: ActionEvent,
  causationId: string | null = null,
  /** 짧은 영문 코드만(예: missing_owner_phone). 자유 문장은 DB가 거절한다. */
  reasonCode: string | null = null,
): Promise<string> {
  const { rows: [inserted] } = await client.query<{ id: string }>(`
    INSERT INTO crm.event_log (shop_id, trace_id, causation_id, event_type, result_code, reason_code)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING id`, [shopId, traceId, causationId, eventType, resultCode, reasonCode]);
  return inserted!.id;
}

export async function latestTraceEvent(
  client: PoolClient, shopId: string, traceId: string, eventTypes: (ActionEvent | FlowEvent)['eventType'][],
): Promise<string | null> {
  const { rows: [row] } = await client.query<{ id: string }>(`
    SELECT id FROM crm.event_log WHERE shop_id = $1 AND trace_id = $2 AND event_type = ANY($3::text[])
    ORDER BY recorded_at DESC, id DESC LIMIT 1`, [shopId, traceId, eventTypes]);
  return row?.id ?? null;
}

/** 승인 사후 문자·보완 카드는 원래 완료 카드(completion_cycle)의 trace에 붙는다. 보낸 카드가 보완 카드면 그 원래 카드. */
export const ROOT_CARD_OF_SENDER = "CASE WHEN sender.kind = 'completion_cycle' THEN sender.id ELSE sender.source_action_card_id END";

/**
 * B8 최소 사건(M12-R13). 받은 연락에서 시작한 흐름은 연락 ID를 trace로 쓴다.
 * ASSUMPTION: 결과 코드 값은 S01 카드·판정 계약(주드)과 맞춰 바꿀 수 있다.
 */
export type FlowEvent =
  | { eventType: 'contact.received'; resultCode: 'stored' | 'duplicate' }
  | { eventType: 'judgment.completed'; resultCode: 'card' | 'no_card' | 'failed' }
  | { eventType: 'card.created'; resultCode: 'created' }
  | { eventType: 'card.superseded'; resultCode: 'superseded' }
  | { eventType: 'card.accepted'; resultCode: 'as_is' | 'edited' }
  | { eventType: 'card.dismissed'; resultCode: 'dismissed' }
  | { eventType: 'card.expired'; resultCode: 'expired' }
  // 통화 합의 바로 반영(M11): 넣었으면 applied(대상 = 넣은 예약), 못 넣었으면 skipped + 막은 이유 코드(#327 리뷰).
  | { eventType: 'appointment.auto_applied'; resultCode: 'applied' | 'skipped' }
  | { eventType: 'sms.queued'; resultCode: 'queued' | 'skipped' }
  | { eventType: 'sms.result'; resultCode: 'sent' | 'failed' | 'skipped' }
  | { eventType: 'undo.applied'; resultCode: 'reverted' }
  // #105 이름 확인에서 [연락처 이름으로 고치기](AC-AGT-17). 대상 = 고객, 전후 = 고객 판. 이름은 넣지 않는다. 사유 name_check.
  | { eventType: 'customer.renamed'; resultCode: 'renamed' }
  // A8 네이버 확정 자동 등록·네이버에서 끝난 취소 반영(N-R9·N-R10). 사유 naver_confirmed·naver_cancelled.
  | { eventType: 'appointment.auto_applied'; resultCode: 'created' | 'cancelled' }
  | { eventType: 'naver.job_result'; resultCode: 'done' | 'failed' | 'stopped' }
  // D-138 지갑 거래 고치기·지움. 대상·전후 참조는 wallet_entry(값은 event_log wallet_revision 줄의 detail에 있다, 053).
  | { eventType: 'wallet.entry_edited'; resultCode: 'edited' }
  | { eventType: 'wallet.entry_voided'; resultCode: 'voided' }
  // 대표 횟수권 바꾸기·횟수권 지우기(숨김). trace = 횟수권 id, 대상 = 고객(횟수권은 대상 종류에 없다).
  | { eventType: 'wallet.pass_primary_set'; resultCode: 'set' }
  | { eventType: 'wallet.pass_hidden'; resultCode: 'hidden' };

export type Actor = 'owner' | 'system' | 'agent' | 'operator';
export type TargetKind = 'contact' | 'action_card' | 'appointment' | 'customer' | 'customer_note'
  | 'calendar_block' | 'sms_message' | 'wallet_entry' | 'naver_job';
/** 변경 전후는 참조만 남긴다. 이름·번호·원문은 넣지 않는다(ST-M12-18, DB CHECK가 막는다). */
export interface Ref { kind: TargetKind; id: string; version?: number }

export interface FlowContext {
  actor: Actor;
  /** 출처 열 값과 같은 목록(source-channel.ts). */
  channel?: SourceChannel;
  target?: Ref;
  contactId?: string;
  before?: Ref;
  after?: Ref;
  /** 짧은 영문 코드(예: booking_request). 자유 문장은 DB가 거절한다. */
  reasonCode?: string;
  ruleVersion?: string;
  elapsedMs?: number;
  /** card.accepted에만: 원장이 어디서 수락했는지(D-135). */
  acceptSurface?: AcceptSurface;
}

export type AcceptSurface = 'web' | 'app' | 'notification';

/** 같은 trace의 마지막 업무 사건 뒤에 잇는다(운영 조회 감사 ops.log_query는 건너뛴다). 호출한 쪽의 매장 트랜잭션 안에서 부른다(업무 쓰기와 함께 롤백). */
export async function recordFlowEvent(
  client: PoolClient, shopId: string, traceId: string, { eventType, resultCode }: FlowEvent, context: FlowContext,
): Promise<string> {
  const { rows: [inserted] } = await client.query<{ id: string }>(`
    INSERT INTO crm.event_log (shop_id, trace_id, causation_id, event_type, result_code, actor, channel,
      target_kind, target_id, contact_id, before_ref, after_ref, reason_code, rule_version, elapsed_ms, accept_surface)
    VALUES ($1, $2, (SELECT id FROM crm.event_log WHERE shop_id = $1 AND trace_id = $2 AND event_type <> 'ops.log_query'
                     ORDER BY recorded_at DESC, id DESC LIMIT 1),
      $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    RETURNING id`, [shopId, traceId, eventType, resultCode, context.actor, context.channel ?? null,
    context.target?.kind ?? null, context.target?.id ?? null, context.contactId ?? null,
    context.before ?? null, context.after ?? null, context.reasonCode ?? null, context.ruleVersion ?? null,
    context.elapsedMs ?? null, context.acceptSurface ?? null]);
  return inserted!.id;
}

/** 같은 trace의 바로 앞 사건(causation)을 찾아 이어서 남긴다. */
export async function recordAfter(
  client: PoolClient, shopId: string, traceId: string, event: ActionEvent, after: (ActionEvent | FlowEvent)['eventType'][],
): Promise<string> {
  return recordActionLog(client, shopId, traceId, event, await latestTraceEvent(client, shopId, traceId, after));
}
