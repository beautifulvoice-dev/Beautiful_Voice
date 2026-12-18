// A6 카드 쓰기 — 판정 작업자의 route. 매장 쓰기 잠금 안, 판정 저장과 같은 트랜잭션에서 대기 카드를 다시 읽고
// planRoute(@bv/judgment/routing)의 계획대로 카드를 만들거나 고친다(에이전트 설계 6절). 모델은 이미 끝났다(잠금 밖).
// - 등록·문의 카드는 손 입력·원장 명령과 같은 createHomeCard·payload 검사를 쓴다.
// - 변경·취소 카드는 대상 예약 스냅샷(@bv/scheduling/booking-target-card TargetSnapshot 모양)을 payload에 담는다.
// - 카드에 이 연락을 근거로 붙인다(contact_ids, 붙이기만 됨). 붙은 연락은 말소되지 않는다(058).
import { changeCancelExpiresAt } from '@bv/scheduling/booking-target-card';
import { planRoute, type CardMenu, type CardOp, type CardWhen, type RouteAppointment } from '@bv/judgment/routing';
import type { PoolClient } from 'pg';
import { type ChangeCancelPayload } from '../actions/change-cancel-cards';
import { createHomeCard, expiresAt, readPayload, type HomeCardPayload } from '../actions/home-cards';
import { recordFlowEvent } from '../common/action-log';
import { recordCardOutcome } from '../common/card-outcome';
import type { SourceChannel } from '../common/source-channel';
import { lockShopWrites } from '../common/shop-lock';
import type { JudgedContact, RouteJudged } from './judge-worker';

/** 원장이 치운 등록 카드를 같은 시각으로 다시 만들지 않는 기간(K-R6). */
const DISMISSED_LOOKBACK_DAYS = 14;

export const writeCards: RouteJudged = async (client, shopId, judged) => {
  // 판정 작업자가 이미 잡았으면 같은 트랜잭션이라 바로 지나간다. 다른 호출부를 위해 남겨 둔다.
  await lockShopWrites(client, shopId);
  const { rows: [who] } = await client.query<{ phone: string | null; customer_id: string | null; received_at: Date; timezone: string }>(`
    SELECT c.counterpart_phone AS phone, c.received_at, s.timezone,
           (SELECT u.id FROM crm.customer u WHERE u.shop_id = c.shop_id AND u.phone = c.counterpart_phone AND u.active ORDER BY u.created_at LIMIT 1) AS customer_id
      FROM crm.inbound_contact c JOIN crm.shop s ON s.id = c.shop_id WHERE c.shop_id = $1 AND c.id = $2`, [shopId, judged.contact.id]);
  if (!who) throw new Error('judged contact disappeared');
  const phone = who.phone && who.phone !== '' ? who.phone : null;

  // 모델에 보여 준 대기 카드를 잠금 안에서 다시 읽는다. 그 사이 치워졌으면 빠진다.
  const cardIds = Object.entries(judged.request.openItemMap).filter(([key]) => key.startsWith('c')).map(([, id]) => id);
  const { rows: openCards } = await client.query<{ id: string; kind: 'booking_registration' | 'inquiry' | 'booking_change' | 'booking_cancel'; start_at: string | null }>(`
    SELECT id, kind, coalesce(payload->>'startAt', payload->>'askedStartAt') AS start_at FROM crm.action_cards
     WHERE shop_id = $1 AND id = ANY($2::uuid[]) AND status = 'pending' ORDER BY created_at, id FOR UPDATE`, [shopId, cardIds]);
  const { rows: dismissed } = phone === null ? { rows: [] } : await client.query<{ start_at: string }>(`
    SELECT payload->>'startAt' AS start_at FROM crm.action_cards
     WHERE shop_id = $1 AND kind = 'booking_registration' AND status = 'dismissed' AND dismiss_reason = 'user'
       AND payload->>'startAt' IS NOT NULL AND resolved_at > now() - interval '${DISMISSED_LOOKBACK_DAYS} days'
       AND (customer_id = $3 OR payload->>'customerPhone' = $2)`, [shopId, phone, who.customer_id]);
  const { rows: appointments } = who.customer_id === null ? { rows: [] } : await client.query<RouteAppointment>(`
    SELECT id, version, start_at AS "startAt", duration_min AS "durationMin", status, menu_id AS "menuId" FROM crm.appointment
     WHERE shop_id = $1 AND customer_id = $2 AND status = 'scheduled' AND start_at > $3 ORDER BY start_at, id`,
  [shopId, who.customer_id, judged.contact.occurredAt]);
  const { rows: menus } = await client.query<{ id: string; name: string; aliases: string[] }>(
    'SELECT id, name, aliases FROM crm.menu WHERE shop_id = $1 AND active ORDER BY created_at, id', [shopId]);

  const plan = planRoute({
    timeZone: who.timezone, receivedAt: judged.contact.occurredAt, knownCustomer: who.customer_id !== null, actions: judged.actions,
    openCards: openCards.map((c) => ({ id: c.id, kind: c.kind, startAt: c.start_at === null ? null : new Date(c.start_at) })),
    dismissedStarts: dismissed.map((d) => new Date(d.start_at)), appointments, menus,
  });
  const receivedAt = who.received_at.toISOString();
  for (const op of plan.ops) await apply(client, shopId, judged, op, { phone, customerId: who.customer_id, receivedAt });
  return { status: plan.status, filterReason: plan.filterReason };
};

interface Party { phone: string | null; customerId: string | null; receivedAt: string }

async function apply(client: PoolClient, shopId: string, judged: JudgedContact, op: CardOp, party: Party): Promise<void> {
  const contactId = judged.contact.id;
  switch (op.op) {
    case 'create_registration':
    case 'create_inquiry': {
      const common = { summary: op.summary, receivedAt: party.receivedAt, customerName: op.nameHint, customerPhone: party.phone };
      const payload: HomeCardPayload = op.op === 'create_inquiry'
        ? { kind: 'inquiry', ...common, askedStartAt: iso(op.askedStartAt) }
        : { kind: 'booking_registration', ...common, durationMin: op.durationMin, ...whenOf(op), ...op.menuId === null && op.menuText === null ? noMenu : menuOf(op) };
      const card = await createHomeCard(client, shopId, { contactId, actionKey: op.actionKey, payload });
      if (card.created) await log(client, shopId, judged, { eventType: 'card.created', resultCode: 'created' }, card.id);
      return;
    }
    case 'update_registration': {
      const { rows: [card] } = await client.query<{ payload: HomeCardPayload }>(
        'SELECT payload FROM crm.action_cards WHERE shop_id = $1 AND id = $2', [shopId, op.cardId]);
      const merged = readPayload({ ...card!.payload, summary: op.summary, durationMin: op.durationMin ?? (card!.payload as { durationMin: number | null }).durationMin,
        ...whenOf(op), ...(op.menuText === null ? {} : menuOf(op)) } as HomeCardPayload);
      const actionKey = (card!.payload as { actionKey?: string }).actionKey;
      await client.query(`
        UPDATE crm.action_cards SET payload = $3, expires_at = $4, contact_ids = CASE WHEN $5 = ANY(contact_ids) THEN contact_ids ELSE contact_ids || $5::uuid END
         WHERE shop_id = $1 AND id = $2 AND status = 'pending'`,
      [shopId, op.cardId, actionKey === undefined ? merged : { ...merged, actionKey }, expiresAt(merged), contactId]);
      return;
    }
    case 'add_reference':
      // #178 답(A): 손님이 거절하면 카드를 닫지 않고 "손님이 거절함" 표시(payload.customerDeclined)만 붙인다. 치우기는 원장.
      // 카드 판(version)은 066 트리거가 올린다(contact_ids·payload가 바뀜). 거절 전 화면의 [수락]은 VERSION_CONFLICT로 막힌다(#336 리뷰).
      // ASSUMPTION: 한 번 붙은 표시는 뒤에 다시 동의해도 지우지 않는다(원장이 흐름을 보고 판단). 취소 요청 표시는 따로 두지 않는다(O4).
      await client.query(`
        UPDATE crm.action_cards SET contact_ids = contact_ids || $3::uuid,
               payload = CASE WHEN $4 THEN payload || '{"customerDeclined": true}'::jsonb ELSE payload END
         WHERE shop_id = $1 AND id = $2 AND status = 'pending' AND NOT ($3 = ANY(contact_ids))`, [shopId, op.cardId, contactId, op.note === 'declined']);
      return;
    case 'create_change':
    case 'create_cancel': {
      const snapshot = (a: RouteAppointment) => ({ appointmentId: a.id, version: a.version, startAt: a.startAt.toISOString(), durationMin: a.durationMin, status: a.status, menuId: a.menuId });
      const when = op.op === 'create_change' ? whenOf(op) : { startAt: null, timeCheck: null };
      const payload: ChangeCancelPayload = {
        kind: op.op === 'create_change' ? 'booking_change' : 'booking_cancel', actionKey: op.actionKey, summary: op.summary, receivedAt: party.receivedAt,
        customerPhone: party.phone, target: op.target && snapshot(op.target), candidates: op.candidates.map(snapshot),
        ...when, durationMin: op.op === 'create_change' ? op.durationMin : null, ...(op.op === 'create_change' ? menuOf(op) : noMenu),
      };
      // 만료는 목록·수락과 같은 함수(J4): 취소 = 대상 시각, 변경 = 대상 시각과 새 시각 중 이른 쪽, 후보면 가장 늦은 후보.
      const expires = changeCancelExpiresAt({
        kind: payload.kind, target: op.target && targetOf(op.target), candidates: op.candidates.map(targetOf),
        startAt: op.op === 'create_change' ? op.startAt : null, durationMin: payload.durationMin, menuId: payload.menuId,
        timeCheck: op.op === 'create_change' ? op.timeCheck : null,
      });
      const { rows: [inserted] } = await client.query<{ id: string }>(`
        INSERT INTO crm.action_cards (shop_id, customer_id, kind, contact_id, payload, expires_at, priority_rank, available_at, target_appointment_id, target_seen_version)
        VALUES ($1, $2, $3, $4, $5, $6, 0, clock_timestamp(), $7, $8)
        ON CONFLICT (shop_id, contact_id, (coalesce(payload->>'actionKey', ''))) WHERE contact_id IS NOT NULL AND status = 'pending' DO NOTHING
        RETURNING id`,
      [shopId, party.customerId, payload.kind, contactId, payload, expires, op.target?.id ?? null, op.target?.version ?? null]);
      if (inserted) await log(client, shopId, judged, { eventType: 'card.created', resultCode: 'created' }, inserted.id);
      return;
    }
    case 'supersede_inquiry': {
      const { rowCount } = await client.query(`
        UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = 'superseded', resolved_at = clock_timestamp()
         WHERE shop_id = $1 AND id = $2 AND status = 'pending' AND kind = 'inquiry'`, [shopId, op.cardId]);
      // 대체도 결과로 남긴다(분모 밖, ST-M12-22). 사건 card.superseded는 recordCardOutcome이 남긴다.
      if (rowCount) {
        const { rows: [old] } = await client.query<{ contact_id: string | null; channel: SourceChannel | null }>(`
          SELECT a.contact_id, c.channel FROM crm.action_cards a LEFT JOIN crm.inbound_contact c ON c.shop_id = a.shop_id AND c.id = a.contact_id
           WHERE a.shop_id = $1 AND a.id = $2`, [shopId, op.cardId]);
        await recordCardOutcome(client, shopId, { cardId: op.cardId, cardKind: 'inquiry', outcome: 'superseded', actor: 'agent',
          ...(old?.contact_id && old.channel ? { contactId: old.contact_id, channel: old.channel } : {}) });
      }
    }
  }
}

const targetOf = (a: RouteAppointment) => ({ appointmentId: a.id, version: a.version, startAt: a.startAt, durationMin: a.durationMin, status: a.status, menuId: a.menuId });
const noMenu: CardMenu = { menuId: null, menuText: null, menuCheck: false };
const menuOf = (op: CardMenu): CardMenu => ({ menuId: op.menuId, menuText: op.menuText, menuCheck: op.menuCheck });
const iso = (at: Date | null) => at === null ? null : at.toISOString();
function whenOf(op: CardWhen): { startAt: string | null; timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null } {
  return { startAt: iso(op.startAt), timeCheck: op.timeCheck && { ruleStartAt: iso(op.timeCheck.ruleStartAt), modelStartAt: iso(op.timeCheck.modelStartAt) } };
}

async function log(client: PoolClient, shopId: string, judged: JudgedContact,
  event: { eventType: 'card.created'; resultCode: 'created' }, cardId: string): Promise<string> {
  await judged.recordJudgment?.();
  return recordFlowEvent(client, shopId, judged.contact.traceId, event, {
    actor: 'agent', channel: judged.contact.channel, contactId: judged.contact.id, target: { kind: 'action_card', id: cardId }, ruleVersion: judged.request.ruleVersion,
  });
}
