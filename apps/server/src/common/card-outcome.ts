import type { PoolClient } from 'pg';
import { classifyAcceptance, type CardFields, type EditedField } from '@bv/scheduling/card-acceptance';
import { recordFlowEvent, type AcceptSurface, type Actor, type FlowEvent, type Ref } from './action-log';
import type { SourceChannel } from './source-channel';

/**
 * B8-2 카드 결과(M12-R2·R3). 카드 줄의 outcome_* 칸(066, 예전 card_outcomes 표). 카드를 수락·치움·만료·대체하는 도메인 코드(S05)가 **같은 트랜잭션**에서 부른다.
 * - 버전 충돌(409)로 거부된 수락은 트랜잭션이 롤백되므로 결과가 남지 않는다(ST-M12-10).
 * - 3초 안에 실행 취소한 치움은 undoCardDismissal로 결과를 지운다(ST-M12-8).
 * - 24시간 안 되돌리기는 결과를 그대로 두고 undo.applied 사건만 더한다(ST-M12-11) — 여기서는 다루지 않는다.
 * - 문의 카드 수락도 결과는 남긴다. 수락 숫자에서 빼는 것은 집계 쪽 일이다(M12-R16).
 *
 * 집계 기준(A4·B16): 그대로 수락 비율 = 그대로 ÷ (그대로 + 고쳐서 + 치움). 만료·대체는 분모 밖에서 따로(ST-M12-22).
 * 대표 숫자는 card_kind = 'booking'이고 contact_id가 있는 카드만(M12-R4). 종류별·채널별로, 하루는 decided_at의
 * 매장 달력일로 끊는다(D-124). 처음 제안 기준 비율은 edited_fields_vs_initial로 따로 낸다(ST-M12-25).
 */
interface CardOutcomeBase {
  cardId: string;
  cardKind: 'booking' | 'inquiry' | 'booking_change' | 'booking_cancel' | 'booking_revert_sms';
  actor: Actor;
  /** 카드를 만든 받은 연락. 원장 명령·시스템 카드는 비운다. */
  contactId?: string;
  channel?: SourceChannel;
}

export type CardOutcomeInput = CardOutcomeBase & (
  | {
    outcome: 'accepted';
    /** 원장이 수락할 때 보낸 cardVersion(S05가 최신 판인지 이미 확인했다). */
    seenVersion: number;
    /** 1판 값. */
    initial: CardFields;
    /** seenVersion 판의 값. */
    seen: CardFields;
    final: CardFields;
    /** 최종 저장값(예: 예약과 그 판). */
    finalRef: Ref;
    /** 원장이 어디서 수락했는지(D-135). */
    acceptSurface: AcceptSurface;
    /** 카드가 생기고 수락까지 걸린 시간(M12-R11). */
    elapsedMs?: number;
  }
  | { outcome: 'dismissed' | 'expired' | 'superseded' }
);

export interface RecordedCardOutcome {
  outcome: 'accepted_as_is' | 'accepted_edited' | 'dismissed' | 'expired' | 'superseded';
  editedFields: EditedField[];
}

export async function recordCardOutcome(client: PoolClient, shopId: string, input: CardOutcomeInput): Promise<RecordedCardOutcome> {
  if (input.contactId !== undefined && input.channel === undefined) {
    throw new TypeError('a card from a contact needs the contact channel');
  }
  const accepted = input.outcome === 'accepted'
    ? {
      vsSeen: classifyAcceptance(input.seen, input.final),
      vsInitial: classifyAcceptance(input.initial, input.final),
    }
    : null;
  const outcome: RecordedCardOutcome['outcome'] = accepted === null
    ? input.outcome as RecordedCardOutcome['outcome']
    : accepted.vsSeen.outcome === 'as_is' ? 'accepted_as_is' : 'accepted_edited';
  const a = input.outcome === 'accepted' ? input : null;

  // 결과는 카드 줄의 outcome_* 칸에 남긴다(066). 이미 결과가 있으면 DB가 23514(action_cards_outcome_final)로 막는다.
  const { rowCount } = await client.query(`
    UPDATE crm.action_cards
       SET outcome = $3, outcome_actor = $4, outcome_channel = $5, outcome_seen_version = $6, outcome_initial_fields = $7,
           outcome_seen_fields = $8, outcome_final_fields = $9, outcome_edited_fields = $10, outcome_edited_vs_initial = $11,
           outcome_final_ref = $12, outcome_decided_at = clock_timestamp()
     WHERE shop_id = $1 AND id = $2`,
  [shopId, input.cardId, outcome, input.actor, input.channel ?? null,
    a?.seenVersion ?? null, a ? JSON.stringify(a.initial) : null, a ? JSON.stringify(a.seen) : null,
    a ? JSON.stringify(a.final) : null, accepted?.vsSeen.editedFields ?? null, accepted?.vsInitial.editedFields ?? null,
    a ? JSON.stringify(a.finalRef) : null]);
  if (rowCount !== 1) throw new Error(`card ${input.cardId} not found in this shop`);

  await recordFlowEvent(client, shopId, await traceOf(client, shopId, input), flowEvent(outcome), {
    actor: input.actor,
    channel: input.channel,
    contactId: input.contactId,
    target: { kind: 'action_card', id: input.cardId },
    ...(a ? {
      before: { kind: 'action_card', id: input.cardId, version: a.seenVersion },
      after: a.finalRef,
      acceptSurface: a.acceptSurface,
      elapsedMs: a.elapsedMs,
    } : {}),
  });
  return { outcome, editedFields: accepted?.vsSeen.editedFields ?? [] };
}

/** 3초 실행 취소: 치움 결과를 지운다. 카드는 대기로 돌아간다(카드 상태는 S05가 바꾼다). 지운 줄이 없으면 false. */
export async function undoCardDismissal(client: PoolClient, shopId: string, cardId: string): Promise<boolean> {
  const { rowCount } = await client.query(`
    UPDATE crm.action_cards
       SET outcome = NULL, outcome_actor = NULL, outcome_channel = NULL, outcome_decided_at = NULL
     WHERE shop_id = $1 AND id = $2 AND outcome = 'dismissed' AND outcome_decided_at > clock_timestamp() - interval '1 minute'`,
  [shopId, cardId]);
  return rowCount === 1;
}

function flowEvent(outcome: RecordedCardOutcome['outcome']): FlowEvent {
  switch (outcome) {
    case 'accepted_as_is': return { eventType: 'card.accepted', resultCode: 'as_is' };
    case 'accepted_edited': return { eventType: 'card.accepted', resultCode: 'edited' };
    case 'dismissed': return { eventType: 'card.dismissed', resultCode: 'dismissed' };
    case 'expired': return { eventType: 'card.expired', resultCode: 'expired' };
    case 'superseded': return { eventType: 'card.superseded', resultCode: 'superseded' };
  }
}

/**
 * 카드 결과 사건의 trace(A10 L-R2). 받은 연락에서 시작한 카드는 그 연락의 trace_id(056) — 판정·카드 생성·말소와 한 줄로 읽힌다.
 * 받은 연락 줄이 없는 옛 흐름(B8-1: 연락 ID를 trace로 썼다)은 연락 ID, 손 입력 카드는 카드 ID.
 */
/** 카드 흐름의 trace: 연락에서 시작했으면 그 연락의 trace, 아니면 카드 id. */
export async function traceOf(client: PoolClient, shopId: string, input: { contactId?: string; cardId: string }): Promise<string> {
  if (input.contactId === undefined) return input.cardId;
  const { rows: [contact] } = await client.query<{ trace_id: string }>(
    'SELECT trace_id FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2', [shopId, input.contactId]);
  return contact?.trace_id ?? input.contactId;
}
