import type { AcceptSurface, BlankField, BookingChanges, BookingWarningItem } from '@bv/contracts';
import { normalizePhone, validateCustomerPatch } from '@bv/customers';
import { classifyAcceptance, toLocalParts, type AcceptanceOutcome, type CardFields } from '@bv/scheduling/card-acceptance';
import { ApiError } from '../../common/api-error';
import { UUID } from '../../customers/customer.service';

// S05 예약 등록 카드 수락·미리 보기의 순수 판정(계약 actions.openapi.yaml /accept·/preview). DB를 읽지 않는다.
// 서비스(home-card-accept.service.ts)가 카드·고객을 읽어 넘기고, 여기서 본문 모양 → 깨끗한 카드 → 카드 값에 달린 422를 가른다.

export type FieldCode = 'REQUIRED' | 'NOT_BLANK' | 'BOTH_FILLED_AND_CLEARED' | 'CUSTOMER_LOCKED' | 'NOT_ALLOWED' | 'INVALID';
type FieldError = { field: string; code: FieldCode };

export interface AcceptBody {
  cardVersion: number;
  changes: BookingChanges;
  /** 미리 보기에는 없다. */
  acceptSurface?: AcceptSurface;
  clearedBlanks: BlankField[];
  targetAppointmentId?: string;
  /** #105 이름 확인 답. 카드에 nameMismatch가 있을 때만. */
  nameCheck?: { choice: 'keep' } | { choice: 'rename'; name: string };
}

/** 수락 판정에 쓰는 카드 값. customer는 지금 붙을 고객(기존 고객이면 id·이름·번호, 처음 보는 손님이면 카드에 적힌 값). */
export interface AcceptCard {
  startAt: string | null;
  durationMin: number | null;
  menuId: string | null;
  menuText: string | null;
  menuCheck: boolean;
  /** 상담만, 매장에 상담 메뉴 없음(C-R2). */
  consult?: boolean;
  timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
  customer: { id: string | null; name: string | null; phone: string | null };
  /** #105: 붙을 기존 고객의 명단 이름과 연락처 이름이 다르다(name-check.ts). */
  nameMismatch: { rosterName: string; contactName: string } | null;
}

export interface AcceptPlan {
  startAt: string;
  /** null이면 메뉴 기본 → 60분(서비스가 정한다). */
  durationMin: number | null;
  menuId: string | null;
  /** 처음 보는 손님이면 등록할 이름·번호. 기존 고객이면 채울 빈 번호만. */
  customerName: string | null;
  customerPhone: string | null;
  /** 원장이 이름을 [비우기]로 확인 — 확정 문자에서 "{고객 이름}님, "을 뺀다(부록 91.1). */
  nameCleared: boolean;
  /** 예약 메모. 못 맞춘 시술명을 비우면 적힌 이름을 남긴다(D-164). */
  memo: string | null;
  sendConfirmation: boolean;
  /** 확인하지 않은(clearedBlanks에 없는) 빈 칸. 수락이면 0개여야 한다. */
  blanks: BlankField[];
  /** #105: 이름 확인이 필요한데 답이 없다. 수락이면 false여야 한다(422 NAME_UNCONFIRMED). */
  nameUnconfirmed: boolean;
  /** #105 rename: 기존 고객 이름을 이 이름으로 고친다(고객 쓰기와 같은 검사). 아니면 null. */
  renameTo: string | null;
  /** #105 keep: 명단 이름 그대로 — 이 연락처 이름은 다시 묻지 않는다. */
  keepContactName: string | null;
}

const BODY_KEYS = ['cardVersion', 'changes', 'acceptSurface', 'clearedBlanks', 'targetAppointmentId', 'nameCheck'];
const PREVIEW_KEYS = ['cardVersion', 'changes', 'targetAppointmentId'];
const CHANGE_KEYS = ['customerId', 'customerName', 'customerPhone', 'startAt', 'durationMin', 'menuId', 'memo', 'sendConfirmation'];
const SURFACES: readonly AcceptSurface[] = ['web', 'app', 'notification'];
const BLANKS: readonly BlankField[] = ['customerName', 'customerPhone', 'menu'];
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** 본문 모양(계약 BookingAcceptRequest·BookingAcceptPreviewRequest). 틀리면 422 VALIDATION_FAILED(INVALID). */
export function readAcceptBody(input: unknown, mode: 'accept' | 'preview'): AcceptBody {
  const errors: FieldError[] = [];
  const bad = (field: string) => errors.push({ field, code: 'INVALID' });
  if (!isObject(input)) throw invalid([{ field: '', code: 'INVALID' }]);
  for (const key of Object.keys(input)) if (!(mode === 'accept' ? BODY_KEYS : PREVIEW_KEYS).includes(key)) bad(key);
  const { cardVersion, changes: rawChanges, acceptSurface, clearedBlanks, targetAppointmentId, nameCheck: rawNameCheck } = input;
  if (!Number.isSafeInteger(cardVersion) || (cardVersion as number) < 1) bad('cardVersion');
  const changes: BookingChanges = {};
  if (!isObject(rawChanges)) bad('changes');
  else {
    for (const key of Object.keys(rawChanges)) if (!CHANGE_KEYS.includes(key)) bad(`changes.${key}`);
    const c = rawChanges;
    if (c.customerId !== undefined) {
      if (isUuid(c.customerId)) changes.customerId = c.customerId.toLowerCase(); else bad('customerId');
    }
    if (c.customerName !== undefined) {
      const name = typeof c.customerName === 'string' ? validateCustomerPatch({ name: c.customerName }) : null;
      if (name?.ok && name.value.name) changes.customerName = name.value.name; else bad('customerName');
    }
    if (c.customerPhone !== undefined) {
      const phone = typeof c.customerPhone === 'string' ? normalizePhone(c.customerPhone) : null;
      if (phone?.ok) changes.customerPhone = phone.phone; else bad('customerPhone');
    }
    if (c.startAt !== undefined) {
      if (isInstant(c.startAt)) changes.startAt = new Date(c.startAt).toISOString(); else bad('startAt');
    }
    if (c.durationMin !== undefined) {
      if (Number.isSafeInteger(c.durationMin) && (c.durationMin as number) >= 1) changes.durationMin = c.durationMin as number;
      else bad('durationMin');
    }
    if (c.menuId !== undefined) {
      if (isUuid(c.menuId)) changes.menuId = c.menuId.toLowerCase(); else bad('menuId');
    }
    if (c.memo !== undefined) {
      if (typeof c.memo === 'string') changes.memo = c.memo; else bad('memo');
    }
    if (c.sendConfirmation !== undefined) {
      if (typeof c.sendConfirmation === 'boolean') changes.sendConfirmation = c.sendConfirmation; else bad('sendConfirmation');
    }
  }
  if (mode === 'accept' && !SURFACES.includes(acceptSurface as AcceptSurface)) bad('acceptSurface');
  let cleared: BlankField[] = [];
  if (clearedBlanks !== undefined) {
    if (Array.isArray(clearedBlanks) && clearedBlanks.every((f) => BLANKS.includes(f)) && new Set(clearedBlanks).size === clearedBlanks.length) {
      cleared = clearedBlanks as BlankField[];
    } else bad('clearedBlanks');
  }
  if (targetAppointmentId !== undefined && !isUuid(targetAppointmentId)) bad('targetAppointmentId');
  let nameCheck: AcceptBody['nameCheck'];
  if (rawNameCheck !== undefined) {
    if (isObject(rawNameCheck) && rawNameCheck.choice === 'keep' && Object.keys(rawNameCheck).length === 1) nameCheck = { choice: 'keep' };
    else if (isObject(rawNameCheck) && rawNameCheck.choice === 'rename' && Object.keys(rawNameCheck).length === 2 && typeof rawNameCheck.name === 'string') {
      const name = validateCustomerPatch({ name: rawNameCheck.name });
      if (name.ok && name.value.name) nameCheck = { choice: 'rename', name: name.value.name }; else bad('nameCheck.name');
    } else bad('nameCheck');
  }
  if (errors.length > 0) throw invalid(errors);
  return {
    ...(nameCheck !== undefined && { nameCheck }),
    cardVersion: cardVersion as number, changes, clearedBlanks: cleared,
    ...(mode === 'accept' && { acceptSurface: acceptSurface as AcceptSurface }),
    ...(targetAppointmentId !== undefined && { targetAppointmentId: targetAppointmentId as string }),
  };
}

/**
 * 폰 알림 [수락]의 깨끗한 카드 판정(ST-M5-12·13, S8-R4). 카드 값과 그 값의 겹침·영업시간 경고로 본다.
 * 메뉴가 빈 카드는 알림에서 고른 menuId 하나만 바꿀 수 있다(ST-M5-33, M5-R18). 빈 배열이면 깨끗하다.
 */
export function notCleanReasons(card: AcceptCard, changes: BookingChanges, warnings: readonly BookingWarningItem[]) {
  const reasons: ('WARNINGS' | 'BLANKS' | 'TIME_CHECK' | 'CHANGES' | 'MENU_CHECK' | 'NAME_CHECK')[] = [];
  if (warnings.length > 0) reasons.push('WARNINGS');
  if (card.customer.name === null || card.customer.phone === null || card.startAt === null && card.timeCheck === null) reasons.push('BLANKS');
  if (card.timeCheck !== null) reasons.push('TIME_CHECK');
  const changed = Object.keys(changes).filter((key) => !(key === 'menuId' && card.menuId === null));
  if (changed.length > 0) reasons.push('CHANGES');
  if (card.menuCheck) reasons.push('MENU_CHECK');
  if (card.nameMismatch !== null) reasons.push('NAME_CHECK');
  return reasons;
}

/**
 * 카드 값에 달린 422(REQUIRED·NOT_BLANK·BOTH_FILLED_AND_CLEARED·CUSTOMER_LOCKED·NOT_ALLOWED)와 수락 값.
 * 빈 칸 확인 누락은 여기서 던지지 않고 plan.blanks로 돌려준다 — 수락은 BLANKS_UNCONFIRMED, 미리 보기는 그대로 보인다.
 */
export function planAcceptance(card: AcceptCard, body: AcceptBody): AcceptPlan {
  const { changes } = body;
  const errors: FieldError[] = [];
  // 변경·취소 카드의 대상 고르기(D-146)는 등록 카드에 없다.
  if (body.targetAppointmentId !== undefined) errors.push({ field: 'targetAppointmentId', code: 'NOT_ALLOWED' });
  // 시간 확인 카드는 원장이 고른 시각이 있어야 한다. 날짜·시각은 비울 수 없다(M5-R17).
  const startAt = changes.startAt ?? (card.timeCheck === null ? card.startAt : null);
  if (startAt === null) errors.push({ field: 'startAt', code: 'REQUIRED' });

  // 기존 고객에 붙은 카드는 이름·번호를 고치지 않는다(고객 화면에서). 빈 번호 채우기만 받는다.
  const existing = card.customer.id !== null;
  if (existing && changes.customerName !== undefined) errors.push({ field: 'customerName', code: 'CUSTOMER_LOCKED' });
  if (existing && changes.customerPhone !== undefined && card.customer.phone !== null) {
    errors.push({ field: 'customerPhone', code: 'CUSTOMER_LOCKED' });
  }
  // D-163: 추천 메뉴("메뉴 확인" + 메뉴 있음)는 원장이 메뉴를 한 번 눌러야 수락된다. 못 맞춘 메뉴는 빈 칸으로 묻는다(D-164).
  if (card.menuCheck && card.menuId !== null && changes.menuId === undefined) errors.push({ field: 'menuId', code: 'REQUIRED' });
  // #105: 이름 확인이 없는 카드에 이름 답을 보내면 받지 않는다.
  if (card.nameMismatch === null && body.nameCheck !== undefined) errors.push({ field: 'nameCheck', code: 'NOT_ALLOWED' });

  const blank: Record<BlankField, boolean> = {
    customerName: !existing && card.customer.name === null,
    customerPhone: card.customer.phone === null,
    menu: card.menuId === null,
  };
  const filled: Record<BlankField, boolean> = {
    customerName: changes.customerName !== undefined,
    customerPhone: changes.customerPhone !== undefined,
    menu: changes.menuId !== undefined,
  };
  for (const field of body.clearedBlanks) {
    if (filled[field]) errors.push({ field: 'clearedBlanks', code: 'BOTH_FILLED_AND_CLEARED' });
    else if (!blank[field]) errors.push({ field: 'clearedBlanks', code: 'NOT_BLANK' });
  }
  const cleared = new Set(body.clearedBlanks);
  const customerName = changes.customerName ?? card.customer.name;
  const customerPhone = changes.customerPhone ?? card.customer.phone;
  // ASSUMPTION: 이름·번호를 둘 다 비운 손님은 고객으로 등록할 수 없다(D-81: 둘 중 하나는 있어야 한다).
  if (!existing && customerName === null && customerPhone === null && cleared.has('customerName') && cleared.has('customerPhone')) {
    errors.push({ field: 'customerName', code: 'REQUIRED' });
  }
  if (errors.length > 0) throw invalid(errors);

  const menuId = changes.menuId ?? card.menuId;
  const keepMenuText = menuId === null && card.menuText !== null;
  // C-R2: 상담 메뉴가 없어 비운 상담 예약은 메모에 "상담"(원장이 메뉴를 고르면 남기지 않는다).
  const consult = menuId === null && card.consult === true ? '상담' : null;
  const memo = [changes.memo?.trim() || null, consult, keepMenuText ? `연락에 적힌 시술명: ${card.menuText}` : null]
    .filter((line): line is string => line !== null).join('\n') || null;
  return {
    startAt: startAt!, durationMin: changes.durationMin ?? card.durationMin, menuId,
    customerName, customerPhone, nameCleared: customerName === null,
    memo, sendConfirmation: changes.sendConfirmation !== false,
    blanks: BLANKS.filter((field) => blank[field] && !filled[field] && !cleared.has(field)),
    nameUnconfirmed: card.nameMismatch !== null && body.nameCheck === undefined,
    renameTo: body.nameCheck?.choice === 'rename' ? body.nameCheck.name : null,
    keepContactName: card.nameMismatch !== null && body.nameCheck?.choice === 'keep' ? card.nameMismatch.contactName : null,
  };
}

/** #105 이름 확인 누락. 어느 이름이 맞는지 한 번 골라야 수락된다. */
export function nameUnconfirmed(mismatch: { rosterName: string; contactName: string }): ApiError<'NAME_UNCONFIRMED'> {
  return new ApiError(422, 'NAME_UNCONFIRMED', '명단 이름과 폰 연락처 이름이 달라요. 어느 이름이 맞는지 골라 주세요.', { ...mismatch });
}

/** 빈 칸 확인 누락(M5-R17). details.fields에 확인하지 않은 칸을 모두 담는다. */
export function blanksUnconfirmed(fields: BlankField[]): ApiError<'BLANKS_UNCONFIRMED'> {
  return new ApiError(422, 'BLANKS_UNCONFIRMED', '빈 칸을 비울지 채울지 골라 주세요.', { fields });
}

/**
 * "그대로 / 고쳐서 수락"(M5-R19, D-94, D-137). 처음 보는 손님은 원장이 고객을 바꾸거나 이미 적힌 이름·번호를 고치지 않았으면
 * 카드의 손님 그대로다(같은 번호 고객에 붙거나 새로 등록돼도). 메모·확정 문자 끄기는 비교하지 않는다.
 */
export function classifyCardAcceptance(
  card: AcceptCard, changes: BookingChanges, final: { customerId: string; startAt: string; durationMin: number; menuId: string | null },
  timeZone: string,
): { seen: CardFields; final: CardFields } & AcceptanceOutcome {
  const seenCustomer: CardFields['customer'] = card.customer.id !== null ? { kind: 'customer', customerId: card.customer.id }
    : card.customer.name !== null || card.customer.phone !== null ? { kind: 'candidate' } : null;
  const retyped = (changes.customerName !== undefined && card.customer.name !== null && changes.customerName !== card.customer.name)
    || (changes.customerPhone !== undefined && card.customer.phone !== null && changes.customerPhone !== card.customer.phone);
  const seenStart = card.timeCheck === null && card.startAt !== null ? toLocalParts(new Date(card.startAt), timeZone) : null;
  const seen: CardFields = {
    customer: seenCustomer, date: seenStart?.date ?? null, time: seenStart?.time ?? null,
    durationMin: card.durationMin, menuId: card.menuId,
  };
  const finalStart = toLocalParts(new Date(final.startAt), timeZone);
  const finalFields: CardFields = {
    customer: { kind: 'customer', customerId: final.customerId,
      ...(card.customer.id === null && { createdFromCandidate: changes.customerId === undefined && !retyped }) },
    date: finalStart.date, time: finalStart.time, durationMin: final.durationMin, menuId: final.menuId,
  };
  return { seen, final: finalFields, ...classifyAcceptance(seen, finalFields) };
}

/** 이름 없이 번호만 있는 손님의 표시 이름(미-M6-8 권장: 번호를 이름으로). 고객 이름 칸은 비울 수 없다. */
export function phoneAsName(phone: string): string {
  const area = phone.startsWith('02') ? 2 : 3;
  if (phone.length < area + 7) return phone;
  return `${phone.slice(0, area)}-${phone.slice(area, -4)}-${phone.slice(-4)}`;
}

function invalid(fields: FieldError[]): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '수락 내용을 확인해 주세요.', { fields });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const isUuid = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && UUID.test(value);
// Date.parse는 2027-02-30을 3/2로 넘겨 버리므로, UTC로 바꾸기 전에 달력에 있는 날짜·시각인지 먼저 본다.
function isInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match.slice(1).map((part) => Number(part ?? 0));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= lastDay && hour <= 23 && minute <= 59 && second <= 59
    && offsetHour <= 23 && offsetMinute <= 59 && Number.isFinite(Date.parse(value));
}
