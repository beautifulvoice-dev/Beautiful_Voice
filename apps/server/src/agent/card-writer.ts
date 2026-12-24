// A6 카드 쓰기 — 판정 작업자의 route. 매장 쓰기 잠금 안, 판정 저장과 같은 트랜잭션에서 대기 카드를 다시 읽고
// planRoute(@bv/judgment/routing)의 계획대로 카드를 만들거나 고친다(에이전트 설계 6절). 모델은 이미 끝났다(잠금 밖).
// - 등록·문의 카드는 손 입력·원장 명령과 같은 createHomeCard·payload 검사를 쓴다.
// - 변경·취소 카드는 대상 예약 스냅샷(@bv/scheduling/booking-target-card TargetSnapshot 모양)을 payload에 담는다.
// - 카드에 이 연락을 근거로 붙인다(contact_ids, 붙이기만 됨). 붙은 연락은 말소되지 않는다(058).
import { changeCancelExpiresAt } from '@bv/scheduling/booking-target-card';
import { decideAutoApply } from '@bv/judgment/auto-apply';
import { CARD_TEXT_LIMITS, clip, planRoute, type CardMenu, type CardOp, type CardWhen, type InquiryRequest, type RouteAppointment } from '@bv/judgment/routing';
import type { PoolClient } from 'pg';
import { type ChangeCancelPayload } from '../actions/change-cancel-cards';
import { createHomeCard, DEFAULT_DURATION_MIN, expiresAt, readPayload, type HomeCardPayload } from '../actions/home-cards';
import { AppointmentM1Service, slotWarnings } from '../appointments-m1/appointment-m1.service';
import { recordFlowEvent } from '../common/action-log';
import { recordCardOutcome } from '../common/card-outcome';
import type { SourceChannel } from '../common/source-channel';
import { lockShopWrites } from '../common/shop-lock';
import type { JudgedContact, RouteJudged } from './judge-worker';

/** 바로 반영도 손 입력·카드 수락과 같은 예약 쓰기 함수로(절대 규칙 3·4). 이 서비스는 주입받는 것이 없다. */
const appointments = new AppointmentM1Service();

/** 원장이 치운 등록 카드를 같은 시각으로 다시 만들지 않는 기간(K-R6). */
const DISMISSED_LOOKBACK_DAYS = 14;

export const writeCards: RouteJudged = async (client, shopId, judged) => {
  // 판정 작업자가 이미 잡았으면 같은 트랜잭션이라 바로 지나간다. 다른 호출부를 위해 남겨 둔다.
  await lockShopWrites(client, shopId);
  if (judged.contact.relayed) return writeRelayed(client, shopId, judged);
  const { rows: [who] } = await client.query<{ phone: string | null; customer_id: string | null; timezone: string }>(`
    SELECT c.counterpart_phone AS phone, s.timezone,
           (SELECT u.id FROM crm.customer u WHERE u.shop_id = c.shop_id AND u.phone = c.counterpart_phone AND u.active ORDER BY u.created_at LIMIT 1) AS customer_id
      FROM crm.inbound_contact c JOIN crm.shop s ON s.id = c.shop_id WHERE c.shop_id = $1 AND c.id = $2`, [shopId, judged.contact.id]);
  if (!who) throw new Error('judged contact disappeared');
  const phone = who.phone && who.phone !== '' ? who.phone : null;

  // 모델에 보여 준 대기 카드를 잠금 안에서 다시 읽는다. 그 사이 치워졌으면 빠진다.
  const cardIds = Object.entries(judged.request.openItemMap).filter(([key]) => key.startsWith('c')).map(([, id]) => id);
  const { rows: openCards } = await client.query<{ id: string; kind: 'booking_registration' | 'inquiry' | 'booking_change' | 'booking_cancel'; start_at: string | null; request: InquiryRequest | null }>(`
    SELECT id, kind, coalesce(payload->>'startAt', payload->>'askedStartAt') AS start_at, payload->>'request' AS request FROM crm.action_cards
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
    openCards: openCards.map((c) => ({ id: c.id, kind: c.kind, startAt: c.start_at === null ? null : new Date(c.start_at), request: c.request })),
    dismissedStarts: dismissed.map((d) => new Date(d.start_at)), appointments, menus,
    onCall: judged.contact.channel === 'call', contactText: judged.contactText ?? null,
  });
  // 화면의 "… 받음"은 연락이 온 때. 만료는 서버가 받은 때부터 센다(expiresAt).
  const receivedAt = judged.contact.occurredAt.toISOString();
  const ops = await autoApply(client, shopId, judged, plan.ops, phone) ? plan.ops.filter((op) => op.op !== 'create_registration') : plan.ops;
  for (const op of ops) await apply(client, shopId, judged, op, { phone, customerId: who.customer_id, receivedAt });
  return { status: plan.status, filterReason: plan.filterReason };
};

/**
 * 대표 번호에서 전해 온 예약 관련 문자(PM 확정 12/24): 손님을 정하지 않은 "전달받은 문의" 한 장. 원문을 본 원장이 손님을 찾아 처리한다.
 * 연락마다 새 카드다 — 번호가 같아도 다른 손님 일일 수 있어 합치지 않는다. 예약 생성·변경·취소, 바로 반영, 번호 채우기를 하지 않는다.
 */
async function writeRelayed(client: PoolClient, shopId: string, judged: JudgedContact): ReturnType<RouteJudged> {
  if (judged.actions.length === 0) return { status: 'ignored', filterReason: 'judged_non_booking' };
  const card = await createHomeCard(client, shopId, { contactId: judged.contact.id, payload: {
    kind: 'inquiry', relayed: true, summary: clip(judged.actions.map((a) => a.summary).join(' / '), CARD_TEXT_LIMITS.summary),
    receivedAt: judged.contact.occurredAt.toISOString(), customerName: null, customerPhone: null, askedStartAt: null,
  } });
  if (card.created) await log(client, shopId, judged, { eventType: 'card.created', resultCode: 'created' }, card.id);
  return { status: 'structured', filterReason: null };
}

interface Party { phone: string | null; customerId: string | null; receivedAt: string }

/**
 * "다녀간 예약"(AC-AGT-23, DEC-217): 통화에서 합의한 시각이 판정하는 지금 이미 지났다(녹음이 늦게 올라옴).
 * 등록 카드에 표시만 달고, 만료는 받은 뒤 48시간·수락하면 문자 없이 기록(home-cards·수락).
 * ASSUMPTION: 기준은 받은 시각이 아니라 판정 시각 — 받은 직후라도 판정이 늦어 지난 시각이면 보통 카드는 곧바로 만료되기 때문.
 * ASSUMPTION: 통화만. 글로 지난 시각을 말한 것은 날짜 읽기 실수일 수 있어 지금처럼 보통 카드다.
 * D-174: 그 항목이 합의(agreed)된 통화만. 요청만 한 통화는 지난 시각이어도 보통 카드다(#328 리뷰).
 */
function pastVisitOf(judged: JudgedContact, op: Extract<CardOp, { op: 'create_registration' }>): { pastVisit?: true } {
  const agreed = judged.actions.find((a) => a.key === op.actionKey)?.agreement === 'agreed';
  return judged.contact.channel === 'call' && agreed && op.timeCheck === null && op.startAt !== null && op.startAt.getTime() <= Date.now()
    ? { pastVisit: true } : {};
}

/**
 * M11 통화 합의 바로 반영(#297 4절, 067). 조건을 다 채우면 카드 대신 예약을 넣고 true. 하나라도 걸리면 false(지금처럼 카드).
 * 이미 매장 쓰기 잠금 안이라 겹침·영업시간 판정과 저장 사이에 다른 쓰기가 끼지 않는다. 확정 문자는 보내지 않고 사전 안내만(10분 늦춤).
 * ASSUMPTION: 매장이 담당자 필수(require_staff_selection)면 담당자를 정할 수 없어 카드로 내린다.
 */
async function autoApply(client: PoolClient, shopId: string, judged: JudgedContact, ops: readonly CardOp[], phone: string | null): Promise<boolean> {
  const first = ops.find((op) => op.op === 'create_registration');
  // 통화에서 새 예약이 나온 경우만 바로 반영 후보다. 그 밖의 연락은 기록도 남기지 않는다.
  if (judged.contact.channel !== 'call' || !first) return false;
  const skip = async (reasonCode: string) => { await logAutoApply(client, shopId, judged, 'skipped', { reasonCode }); return false; };
  if (phone === null) return skip('customer_not_matched');
  const { rows: [shop] } = await client.query<{ on: boolean; staff: boolean }>(
    'SELECT call_agreed_auto_apply AS on, require_staff_selection AS staff FROM crm.shop WHERE id = $1', [shopId]);
  if (shop?.staff) return skip('staff_required');
  const { rows: customers } = await client.query<{ id: string }>(
    'SELECT id FROM crm.customer WHERE shop_id = $1 AND phone = $2 AND active ORDER BY created_at LIMIT 2', [shopId, phone]);
  // 지연·시계 어긋남 판정용 시각(#327 리뷰). 통화 끝 = 앱이 적은 시각 + 길이, 받은 시각은 서버 시계.
  // 받아쓰기 신뢰도도 같이 읽는다 — 숫자가 있고 기준 미만이면 카드, 없으면(null) 구조 조건만 본다(#187 C).
  const { rows: [times] } = await client.query<{ occurred_at: Date; received_at: Date; ended_at: Date; confidence: number | null }>(`
    SELECT occurred_at, received_at, occurred_at + make_interval(secs => coalesce(duration_ms, 0) / 1000.0) AS ended_at,
           transcript_confidence AS confidence
      FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2`, [shopId, judged.contact.id]);
  const agreement = judged.actions.find((a) => a.key === first.actionKey)?.agreement ?? null;
  // 스위치가 꺼져 있어도 판정은 해 두고 이유(switch_off)를 남긴다 — 켜면 무엇이 바로 들어갔을지 본다(#297 그림자 기록).
  const decision = decideAutoApply({
    switchOn: shop?.on === true, channel: 'call', ops, agreement, phoneCustomers: customers.length, now: new Date(),
    callEndedAt: times!.ended_at, occurredAt: times!.occurred_at, receivedAt: times!.received_at, transcriptConfidence: times!.confidence,
  });
  if (!decision.ok) return skip(decision.blockers[0]!);
  const op = decision.registration;
  const { rows: [menu] } = op.menuId === null ? { rows: [] } : await client.query<{ duration: number | null; cleanup: number | null }>(
    'SELECT default_duration_min AS duration, default_cleanup_min AS cleanup FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, op.menuId]);
  const durationMin = op.durationMin ?? menu?.duration ?? DEFAULT_DURATION_MIN;
  const cleanupMin = menu?.cleanup ?? 0;
  if ((await slotWarnings(client, shopId, { start: op.startAt!, durationMin, staffId: null, cleanupMin })).length > 0) return skip('slot_warning');
  const saved = await appointments.create(client, shopId, {
    customerId: customers[0]!.id, menuId: op.menuId, staffId: null, startAt: op.startAt!.toISOString(), durationMin, cleanupMin,
    memo: op.consult ? CONSULT_MEMO : null,
  }, 'call', new Date(), { revertible: true, autoAppliedContactId: judged.contact.id });
  await logAutoApply(client, shopId, judged, 'applied', { target: { kind: 'appointment', id: saved.id } });
  return true;
}

async function logAutoApply(client: PoolClient, shopId: string, judged: JudgedContact, resultCode: 'applied' | 'skipped',
  extra: { target?: { kind: 'appointment'; id: string }; reasonCode?: string }): Promise<string> {
  await judged.recordJudgment?.();
  return recordFlowEvent(client, shopId, judged.contact.traceId, { eventType: 'appointment.auto_applied', resultCode }, {
    actor: 'agent', channel: judged.contact.channel, contactId: judged.contact.id, ruleVersion: judged.request.ruleVersion, ...extra,
  });
}

async function apply(client: PoolClient, shopId: string, judged: JudgedContact, op: CardOp, party: Party): Promise<void> {
  const contactId = judged.contact.id;
  switch (op.op) {
    case 'create_registration':
    case 'create_inquiry': {
      const common = { summary: op.summary, receivedAt: party.receivedAt, customerName: op.nameHint, customerPhone: party.phone };
      const payload: HomeCardPayload = op.op === 'create_inquiry'
        ? { kind: 'inquiry', ...common, askedStartAt: iso(op.askedStartAt), ...op.request && { request: op.request } }
        : { kind: 'booking_registration', ...common, durationMin: op.durationMin, ...whenOf(op), ...op.menuId === null && op.menuText === null && !op.consult ? noMenu : menuOf(op),
          ...pastVisitOf(judged, op) };
      const card = await createHomeCard(client, shopId, { contactId, actionKey: op.actionKey, payload });
      if (card.created) await log(client, shopId, judged, { eventType: 'card.created', resultCode: 'created' }, card.id);
      return;
    }
    case 'update_registration': {
      const { rows: [card] } = await client.query<{ payload: HomeCardPayload; received_at: Date | null }>(`
        SELECT a.payload, c.received_at FROM crm.action_cards a LEFT JOIN crm.inbound_contact c ON c.shop_id = a.shop_id AND c.id = a.contact_id
         WHERE a.shop_id = $1 AND a.id = $2`, [shopId, op.cardId]);
      // AC-AGT-21: 메뉴를 말하지 않은 연락은 앞 메뉴·길이를 남긴다. 메뉴를 다시 말하면(상담 포함) 길이도 그 연락 값 → 없으면 메뉴 기본(C-R2).
      const menuSaid = op.menuText !== null || op.consult === true;
      const merged = readPayload({ ...card!.payload, summary: op.summary,
        durationMin: menuSaid ? op.durationMin : op.durationMin ?? (card!.payload as { durationMin: number | null }).durationMin,
        ...whenOf(op), ...(menuSaid ? menuOf(op) : {}) } as HomeCardPayload);
      const actionKey = (card!.payload as { actionKey?: string }).actionKey;
      await client.query(`
        UPDATE crm.action_cards SET payload = $3, expires_at = $4, contact_ids = CASE WHEN $5 = ANY(contact_ids) THEN contact_ids ELSE contact_ids || $5::uuid END
         WHERE shop_id = $1 AND id = $2 AND status = 'pending'`,
      [shopId, op.cardId, actionKey === undefined ? merged : { ...merged, actionKey }, expiresAt(merged, card!.received_at ?? undefined), contactId]);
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
/** 상담 메뉴가 없는 매장의 상담 예약 메모(C-R2). */
export const CONSULT_MEMO = '상담';
const noMenu: CardMenu = { menuId: null, menuText: null, menuCheck: false };
const menuOf = (op: CardMenu): CardMenu => ({ menuId: op.menuId, menuText: op.menuText, menuCheck: op.menuCheck, consult: op.consult === true });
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
