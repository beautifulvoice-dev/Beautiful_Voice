// A6 예약 변경·취소 카드 — 대기 목록 모양, 수락 미리 보기·수락(계약 actions.openapi.yaml /accept·/accept/preview, ST-M5-6).
// 카드는 판정 작업자(card-writer)가 대상 예약 스냅샷과 함께 만든다. 판정은 @bv/scheduling/booking-target-card(J1~J4)가 하고,
// 예약 쓰기는 손 입력과 같은 도메인 함수(AppointmentM1Service.update·setStatus)가 한다(절대 규칙 4). 늘 원장 승인(Tier 2).
// 판정 순서(계약): 본문 형식 422 → 409 VERSION_CONFLICT → 409 CARD_EXPIRED → (알림) 409 CARD_NOT_CLEAN(KIND) → 카드 값 422 → 409 TARGET_CANCELLED·TARGET_CHANGED.
// D-158: 대상 예약이 취소됐으면 치우기만(TARGET_CANCELLED). 원장이 손으로 바꿨으면 한 번 막고 지금 예약을 보인다(TARGET_CHANGED) —
// 수락 쪽이 카드의 대상 스냅샷을 지금 값으로 고쳐(카드 판 +1) 새 cardVersion으로 다시 수락하면 통과한다.
import type {
  BookingCancelAccepted, BookingCancelCard, BookingCancelPreview, BookingChangeAccepted, BookingChangeCard, BookingChangePreview,
  BookingWarningItem, CardTarget, ConfirmationSmsPlan,
} from '@bv/contracts';
import {
  changeSeenFields, checkChangeCancelBody, type ChangeCancelCard, type TargetSnapshot,
} from '@bv/scheduling/booking-target-card';
import { classifyAcceptance, toLocalParts, type CardFields } from '@bv/scheduling/card-acceptance';
import type { PoolClient } from 'pg';
import { slotWarnings, type AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import { invalid } from '../customers/customer.service';

/** action_cards.payload의 변경·취소 카드 모양(card-writer가 쓴다). 시각은 ISO 문자열. */
export interface ChangeCancelPayload {
  kind: 'booking_change' | 'booking_cancel';
  actionKey?: string;
  summary: string;
  receivedAt: string;
  customerPhone: string | null;
  target: StoredTarget | null;
  candidates: StoredTarget[];
  startAt: string | null;
  durationMin: number | null;
  menuId: string | null;
  menuText: string | null;
  menuCheck: boolean;
  timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
}

interface StoredTarget { appointmentId: string; version: number; startAt: string; durationMin: number; status: string; menuId: string | null }

interface LiveAppointment {
  id: string; version: number; startAt: Date; durationMin: number; status: string; menuId: string | null; menuName: string | null;
  customerId: string | null; customerName: string | null; customerPhone: string | null; customerHidden: boolean;
}

export const isChangeCancelKind = (kind: string | null): kind is ChangeCancelPayload['kind'] => kind === 'booking_change' || kind === 'booking_cancel';

/**
 * 카드가 본 대상 스냅샷과 지금 예약을 견준다(D-158, AC-M5-17). 예정이 아니거나 없으면 cancelled(치우기만).
 * 판(version)이 다르면 changed — 메모 같은 칸만 고쳐도 한 번 막는다. 같은 판이면 same.
 */
export function targetState(snapshot: { version: number }, current: { version: number; status: string } | null): 'same' | 'changed' | 'cancelled' {
  if (current === null || current.status !== 'scheduled') return 'cancelled';
  return current.version === snapshot.version ? 'same' : 'changed';
}

/** 409 TARGET_CHANGED. 수락(accept)은 이 오류를 받으면 카드 스냅샷을 고친 뒤 새 cardVersion을 details에 더해 돌려준다. */
export class TargetChangedError extends ApiError<'TARGET_CHANGED'> {
  constructor(readonly target: CardTarget, cardVersion?: number) {
    super(409, 'TARGET_CHANGED', '그사이 예약이 바뀌었어요. 지금 예약 내용을 확인하고 다시 수락하거나 치워 주세요.',
      cardVersion === undefined ? { target } : { target, cardVersion });
  }
}

const targetCancelled = () => new ApiError(409, 'TARGET_CANCELLED', '예약이 이미 취소됐어요. 카드를 치워 주세요.');

const date = (v: string | null) => v === null ? null : new Date(v);
const snapshot = (t: StoredTarget): TargetSnapshot => ({ ...t, startAt: new Date(t.startAt) });

export function storedCard(payload: ChangeCancelPayload): ChangeCancelCard {
  return {
    kind: payload.kind, target: payload.target && snapshot(payload.target), candidates: payload.candidates.map(snapshot),
    startAt: date(payload.startAt), durationMin: payload.durationMin, menuId: payload.menuId,
    timeCheck: payload.timeCheck && { ruleStartAt: date(payload.timeCheck.ruleStartAt), modelStartAt: date(payload.timeCheck.modelStartAt) },
  };
}

async function readAppointments(client: PoolClient, shopId: string, ids: string[], lock = false): Promise<Map<string, LiveAppointment>> {
  if (ids.length === 0) return new Map();
  const { rows } = await client.query<LiveAppointment>(`
    SELECT a.id, a.version, a.start_at AS "startAt", a.duration_min AS "durationMin", a.status, a.menu_id AS "menuId", m.name AS "menuName",
           u.id AS "customerId", coalesce(u.name, a.guest_name) AS "customerName", u.phone AS "customerPhone", u.active IS FALSE AS "customerHidden"
      FROM crm.appointment a LEFT JOIN crm.menu m ON m.shop_id = a.shop_id AND m.id = a.menu_id
      LEFT JOIN crm.customer u ON u.shop_id = a.shop_id AND u.id = a.customer_id
     WHERE a.shop_id = $1 AND a.id = ANY($2::uuid[]) ${lock ? 'FOR UPDATE OF a' : ''}`, [shopId, ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

function cardTarget(a: LiveAppointment): CardTarget {
  return { appointmentId: a.id, version: a.version, startAt: a.startAt.toISOString(), durationMin: a.durationMin,
    menu: a.menuId !== null && a.menuName !== null ? { id: a.menuId, name: a.menuName } : null };
}

/**
 * 변경 카드의 예약 길이: 원장이 정한 길이 → 카드(모델)가 정한 길이 → 메뉴를 바꿨으면 새 메뉴 기본 길이 → 지금 예약 길이(#323 리뷰).
 * 60분 메뉴를 90분 메뉴로 바꿨는데 옛 60분으로 저장·겹침 검사하지 않게 한다.
 */
async function changeDuration(client: PoolClient, shopId: string, explicit: number | null, menuId: string | null,
  target: Pick<LiveAppointment, 'durationMin' | 'menuId'>): Promise<number> {
  if (explicit !== null) return explicit;
  if (menuId !== null && menuId !== target.menuId) {
    const { rows: [menu] } = await client.query<{ duration: number | null }>(
      'SELECT default_duration_min AS duration FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, menuId]);
    if (menu?.duration != null) return menu.duration;
  }
  return target.durationMin;
}

/** 옮길 자리의 겹침·영업시간 경고. 옮기는 예약 자신과의 겹침은 뺀다. */
async function moveWarnings(client: PoolClient, shopId: string, appointmentId: string, start: Date, durationMin: number): Promise<BookingWarningItem[]> {
  const SLOT = new Set(['OVERLAP_APPOINTMENT', 'OVERLAP_BLOCK', 'OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY']);
  return (await slotWarnings(client, shopId, { start, durationMin, staffId: null, cleanupMin: 0 }))
    .map((w) => ({ ...w, relatedIds: w.relatedIds.filter((id) => id !== appointmentId) }))
    .filter((w) => SLOT.has(w.code) && !(w.code === 'OVERLAP_APPOINTMENT' && w.relatedIds.length === 0)) as BookingWarningItem[];
}

type Base = Omit<BookingChangeCard, 'kind' | 'target' | 'targetCandidates' | 'candidateTotal' | 'targetChanged' | 'startAt' | 'durationMin' | 'menu' | 'menuCheck' | 'menuText' | 'timeCheck' | 'warnings'>;

/**
 * 카드에 고객이 없으면(네이버 알림에는 번호가 없다) 대상 예약의 손님을 보인다. 아직 손님을 안 고른 네이버 예약은 예약에 적힌 이름만 있다.
 * 후보가 여럿이면 모두 같은 값만 쓴다 — 동명이인을 한 사람으로 보이지 않게.
 */
function customerOf(base: Base['customer'], appointments: LiveAppointment[]): Base['customer'] {
  const [first, ...rest] = appointments;
  if (base.id !== null || !first) return base;
  const same = <K extends 'customerId' | 'customerName' | 'customerPhone'>(key: K) => rest.every((a) => a[key] === first[key]) ? first[key] : null;
  const id = same('customerId');
  return { id, name: same('customerName') ?? base.name, phone: same('customerPhone') ?? base.phone, hidden: id !== null && first.customerHidden };
}

/** 대기 목록의 변경·취소 카드. 대상은 지금 예약 값, targetChanged는 수락의 409와 같은 판정(J3). */
export async function toChangeCancelHomeCard(
  client: PoolClient, shopId: string, payload: ChangeCancelPayload, base: Base, menuName: string | null,
): Promise<BookingChangeCard | BookingCancelCard> {
  const card = storedCard(payload);
  const live = await readAppointments(client, shopId, [payload.target, ...payload.candidates].flatMap((t) => t ? [t.appointmentId] : []));
  const now = (id: string) => live.get(id) ?? null;
  const target = card.target && now(card.target.appointmentId);
  const targetChanged = card.target !== null && targetState(card.target, target) !== 'same';
  const open = card.candidates.flatMap((c) => { const a = now(c.appointmentId); return a && a.status === 'scheduled' ? [a] : []; });
  const candidates = open.map(cardTarget);
  const shown = { ...base, customer: customerOf(base.customer, target ? [target] : open) };
  const choice = {
    target: target ? cardTarget(target) : null, targetCandidates: card.target ? [] : candidates,
    candidateTotal: card.target ? 1 : candidates.length, targetChanged,
  };
  if (payload.kind === 'booking_cancel') return { ...shown, kind: 'booking_cancel', ...choice };
  const warnings = target && payload.startAt !== null && payload.timeCheck === null && !targetChanged
    ? await moveWarnings(client, shopId, target.id, new Date(payload.startAt),
      await changeDuration(client, shopId, payload.durationMin, payload.menuId, target)) : [];
  return {
    ...shown, kind: 'booking_change', ...choice, startAt: payload.timeCheck ? null : payload.startAt, durationMin: payload.durationMin,
    menu: payload.menuId !== null && menuName !== null ? { id: payload.menuId, name: menuName } : null,
    menuCheck: payload.menuCheck, menuText: payload.menuText, timeCheck: payload.timeCheck, warnings,
  };
}

export interface ChangeCancelBody {
  cardVersion: number;
  acceptSurface?: string;
  targetAppointmentId?: string;
  clearedBlanks?: string[];
  changes: { startAt?: string; durationMin?: number; menuId?: string; sendConfirmation?: boolean; customerId?: string;
    customerName?: string; customerPhone?: string; memo?: string };
}

export type ChangeCancelResult = { accepted: BookingChangeAccepted | BookingCancelAccepted; finalRef: { id: string; version: number }; seen: CardFields; final: CardFields }
  | { preview: BookingChangePreview | BookingCancelPreview };

/**
 * 변경·취소 카드 수락(mode accept) 또는 미리 보기(preview: 같은 쓰기를 세이브포인트 안에서 해 보고 되돌림).
 * 카드 잠금·버전·만료는 호출부(home-card-accept)가 먼저 봤다. 카드 상태·결과 기록도 호출부가 한다.
 * 잠금 순서: 호출부 lockCard()가 매장 쓰기 잠금 → 카드 줄을 잡은 뒤 여기서 대상 예약 줄을 잡는다. 손 수정(매장 잠금 → 예약 줄)과
 * 같은 순서라 교착이 없다. 이 함수를 다른 곳에서 부르면 먼저 lockShopWrites()를 잡아야 한다(#323 리뷰).
 */
export async function settleChangeCancel(
  client: PoolClient, shopId: string, appointments: AppointmentM1Service, payload: ChangeCancelPayload, cardVersion: number,
  body: ChangeCancelBody, mode: 'accept' | 'preview', timeZone: string,
): Promise<ChangeCancelResult> {
  // ASSUMPTION(계약): 변경·취소는 앱에서 열어 수락한다 — 알림 바로 수락은 409 CARD_NOT_CLEAN(KIND).
  if (body.acceptSurface === 'notification') throw new ApiError(409, 'CARD_NOT_CLEAN', '앱에서 카드를 열어 수락해 주세요.', { reasons: ['KIND'] });
  const card = storedCard(payload);
  const checked = checkChangeCancelBody(card, body);
  if (!checked.ok) throw invalid(checked.fields);
  const chosen = checked.target;
  const current = (await readAppointments(client, shopId, [chosen.appointmentId], true)).get(chosen.appointmentId) ?? null;
  const state = targetState(chosen, current);
  if (state === 'cancelled') throw targetCancelled();
  if (state === 'changed') throw new TargetChangedError(cardTarget(current!));
  const target = current!;
  const send = body.changes.sendConfirmation ?? true;
  if (mode === 'preview') await client.query('SAVEPOINT change_cancel_preview');

  let result: ChangeCancelResult;
  if (card.kind === 'booking_cancel') {
    const saved = await appointments.setStatus(client, shopId, target.id, { version: target.version, status: 'cancelled' });
    // ASSUMPTION: 취소 확정 문자 종류·양식이 아직 없다(손으로 취소해도 문자를 만들지 않음). 카드 수락도 같게 보내지 않는다 — PM 확인 필요.
    const confirmationSms: ConfirmationSmsPlan = { willSend: false, reason: send ? null : 'turned_off', scheduledAt: null };
    const fields: CardFields = { customer: null, ...toLocalParts(target.startAt, timeZone), durationMin: target.durationMin, menuId: target.menuId };
    result = mode === 'preview'
      ? { preview: { kind: 'booking_cancel', cardVersion, result: 'as_is', editedFields: [], target: cardTarget(target), confirmationSms } }
      : { accepted: { kind: 'booking_cancel', outcome: 'accepted', result: 'as_is', editedFields: [], appointmentId: target.id,
        appointmentVersion: saved.version, confirmationSms }, finalRef: { id: target.id, version: saved.version }, seen: fields, final: fields };
  } else {
    const startAt = body.changes.startAt ?? card.startAt?.toISOString() ?? target.startAt.toISOString();
    const menuId = body.changes.menuId ?? card.menuId ?? target.menuId;
    const durationMin = await changeDuration(client, shopId, body.changes.durationMin ?? card.durationMin ?? null, menuId, target);
    const saved = await appointments.update(client, shopId, target.id, { version: target.version, startAt, durationMin, menuId, sendConfirmation: send });
    const warnings = (saved.warnings as { code: string; relatedIds: string[] }[]).filter((w) =>
      ['OVERLAP_APPOINTMENT', 'OVERLAP_BLOCK', 'OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY'].includes(w.code)) as BookingWarningItem[];
    // 시각이 그대로면(길이·메뉴만) 변경 문자가 없다(손 입력과 같음).
    const confirmationSms: ConfirmationSmsPlan = saved.confirmationSms ?? { willSend: false, reason: send ? null : 'turned_off', scheduledAt: null };
    const seen = changeSeenFields(card, snapshot({ appointmentId: target.id, version: target.version, startAt: target.startAt.toISOString(),
      durationMin: target.durationMin, status: target.status, menuId: target.menuId }), timeZone);
    const final: CardFields = { customer: null, ...toLocalParts(new Date(startAt), timeZone), durationMin, menuId };
    const judged = classifyAcceptance(seen, final);
    const menu = menuId === null ? null : await client.query<{ name: string }>('SELECT name FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, menuId])
      .then((r) => r.rows[0] ? { id: menuId, name: r.rows[0].name } : null);
    result = mode === 'preview'
      ? { preview: { kind: 'booking_change', cardVersion, result: judged.outcome, editedFields: judged.editedFields, target: cardTarget(target),
        startAt: new Date(startAt).toISOString(), durationMin, menu, warnings, confirmationSms } }
      : { accepted: { kind: 'booking_change', outcome: 'accepted', result: judged.outcome, editedFields: judged.editedFields, appointmentId: target.id,
        appointmentVersion: saved.version, previousStartAt: target.startAt.toISOString(), startAt: new Date(startAt).toISOString(), warnings, confirmationSms },
      finalRef: { id: target.id, version: saved.version }, seen, final };
  }
  if (mode === 'preview') await client.query('ROLLBACK TO SAVEPOINT change_cancel_preview');
  return result;
}

/**
 * D-158: 막힌 수락 뒤 카드의 대상 스냅샷을 지금 예약 값으로 고친다(카드 판 +1). 원장이 본 판(seenVersion)이 그대로이고
 * 대상이 아직 예정일 때만. 같은 잠금 안에서 읽은 대상과 저장한 카드 판을 함께 돌려준다. 카드가 바뀌었거나 닫혔으면 null.
 */
export async function refreshCardTarget(
  client: PoolClient, shopId: string, cardId: string, seenVersion: number, appointmentId: string,
): Promise<{ target: CardTarget; cardVersion: number } | null> {
  await lockShopWrites(client, shopId);
  const { rows: [card] } = await client.query<{ payload: ChangeCancelPayload }>(`
    SELECT payload FROM crm.action_cards
     WHERE shop_id = $1 AND id = $2 AND status = 'pending' AND version = $3 AND kind IN ('booking_change', 'booking_cancel') FOR UPDATE`,
  [shopId, cardId, seenVersion]);
  if (!card) return null;
  const current = (await readAppointments(client, shopId, [appointmentId], true)).get(appointmentId);
  if (!current || current.status !== 'scheduled') throw targetCancelled();
  const fresh: StoredTarget = { appointmentId, version: current.version, startAt: current.startAt.toISOString(),
    durationMin: current.durationMin, status: current.status, menuId: current.menuId };
  const payload: ChangeCancelPayload = {
    ...card.payload,
    target: card.payload.target?.appointmentId === appointmentId ? fresh : card.payload.target,
    candidates: card.payload.candidates.map((c) => c.appointmentId === appointmentId ? fresh : c),
  };
  const { rows: [saved] } = await client.query<{ version: number }>(`
    UPDATE crm.action_cards SET payload = $3, target_seen_version = CASE WHEN target_appointment_id = $4 THEN $5 ELSE target_seen_version END
     WHERE shop_id = $1 AND id = $2 RETURNING version`, [shopId, cardId, payload, appointmentId, current.version]);
  return { target: cardTarget(current), cardVersion: saved!.version };
}
