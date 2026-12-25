import type { BookingCard, BookingWarningItem, CancelSmsCard, CardChannel, CustomerLinkCard, HomeCard, InquiryCard, NaverFollowUpCard } from '@bv/contracts';
import { normalizePhone } from '@bv/customers';
import type { PoolClient } from 'pg';
import { slotWarnings } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { UUID } from '../customers/customer.service';
import { nameMismatchOf } from './name-check';
import { toCancelSmsCard, type RevertSmsPayload } from '../sms/booking-revert-sms-card';
import { toNaverFollowUpCard, type NaverFollowUpPayload } from '../naver/naver-follow-up';
import { isChangeCancelKind, toChangeCancelHomeCard, type ChangeCancelPayload } from './change-cancel-cards';

// S05 예약 등록·문의 카드(M5-F1·F2, 계약 #229). 완료 계열 카드와 같은 표(action_cards)에 두고,
// 종류별 값은 payload에 담는다(050, ADR-0010). 목록 순서는 완료 계열 카드 다음, 카드가 생긴 순서다.

/** action_cards.payload에 저장하는 모양. 계약 응답은 목록에서 고객·메뉴·경고를 붙여 만든다. */
export type HomeCardPayload =
  | {
    kind: 'booking_registration'; summary: string; receivedAt: string; customerName: string | null; customerPhone: string | null;
    startAt: string | null; durationMin: number | null; menuId: string | null;
    /** 연락에 적힌 시술명 그대로와 "메뉴 확인" 표시(D-155). 메뉴를 포함·첫 낱말로 맞췄거나 못 맞췄으면 menuCheck. */
    menuText: string | null; menuCheck: boolean;
    timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
    /** "다녀간 예약"(AC-AGT-23, DEC-217) — 통화로 합의한 시각이 판정 때 이미 지났다. 없으면 false. */
    pastVisit?: boolean;
    /** 상담만인데 매장에 상담 메뉴가 없다(C-R2) — 메뉴는 비고 수락하면 메모에 "상담". 없으면 false. */
    consult?: boolean;
  }
  | {
    kind: 'inquiry'; summary: string; receivedAt: string; customerName: string | null; customerPhone: string | null;
    askedStartAt: string | null;
    /** 대상 예약을 못 찾은 변경·취소 요청(D-88 예외 판정용, 응답에는 안 나감). 질문 문의면 없음. */
    request?: 'change' | 'cancel';
    /** 대표 번호에서 전해 온 문자("전달받은 문의"). 손님·번호·물어본 시각은 늘 비어 있다. 없으면 false. */
    relayed?: true;
  };

export interface NewHomeCard {
  /** 카드를 만든 받은 연락. 원장 명령으로 만든 카드는 없다. */
  contactId: string | null;
  payload: HomeCardPayload;
  /** 한 연락에서 카드가 여럿일 때(시각 후보마다, K-R1) 판정 항목 key. 같은 연락·같은 key의 대기 카드는 한 장. */
  actionKey?: string | null;
}

/** 시술 길이를 모를 때(메뉴·카드 모두 비면) 쓰는 기본 길이(계약 durationMin 설명: 메뉴 기본 → 60분). */
export const DEFAULT_DURATION_MIN = 60;
const HOUR = 3_600_000;
const INQUIRY_TTL_MS = 48 * HOUR;

/**
 * 받은 연락·원장 명령으로 예약·문의 카드를 만든다. 같은 받은 연락으로 대기 카드가 이미 있으면 그 카드를 돌려준다(재전송·재시도).
 * 같은 번호의 고객이 있으면(숨긴 고객 포함) 그 고객에 붙이고, 없으면 처음 보는 손님으로 둔다 — 고객 등록은 수락 때 한다(M5-R6).
 * 고객 붙이기는 카드를 만들 때 한 번이다. 대기 중에 원장이 그 번호로 고객을 등록하면 수락 때 번호로 다시 맞춘다(S05 수락 PR).
 * ASSUMPTION: 한 연락에 대기 카드는 한 장(대기 중 재전송은 같은 카드). 닫힌 뒤 같은 연락으로 다시 부르면 새 카드가 생긴다 —
 * 재처리(만료 뒤 다시 정리)를 막지 않으려는 것이고, 재전송 중복은 받은 연락 표의 앱 연락 ID UNIQUE가 먼저 막는다.
 */
export async function createHomeCard(client: PoolClient, shopId: string, input: NewHomeCard): Promise<{ id: string; created: boolean }> {
  const checked = readPayload(input.payload);
  const actionKey = input.actionKey ?? null;
  if (actionKey !== null && !/^[A-Za-z0-9_-]{1,32}$/.test(actionKey)) throw badCard('actionKey');
  const payload = actionKey === null ? checked : { ...checked, actionKey };
  if (input.contactId !== null && !UUID.test(input.contactId)) throw badCard('contactId');
  if (payload.kind === 'booking_registration' && payload.menuId !== null) {
    const { rowCount } = await client.query('SELECT 1 FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, payload.menuId]);
    if (!rowCount) throw badCard('menuId');
  }
  const customerId = payload.customerPhone === null ? null : (await client.query<{ id: string }>(
    'SELECT id FROM crm.customer WHERE shop_id = $1 AND phone = $2', [shopId, payload.customerPhone])).rows[0]?.id ?? null;
  // 만료는 서버가 받은 때부터 — 부르는 쪽이 빠뜨리지 않게 여기서 읽는다(문자·통화·네이버 공통). 연락 없는 카드는 payload.receivedAt.
  const serverReceivedAt = input.contactId === null ? undefined : (await client.query<{ received_at: Date }>(
    'SELECT received_at FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2', [shopId, input.contactId])).rows[0]?.received_at;
  const { rows: [inserted] } = await client.query<{ id: string }>(`
    INSERT INTO crm.action_cards (shop_id, customer_id, kind, contact_id, payload, expires_at, priority_rank, available_at)
    VALUES ($1, $2, $3, $4, $5, $6, 0, clock_timestamp())
    ON CONFLICT (shop_id, contact_id, (coalesce(payload->>'actionKey', ''))) WHERE contact_id IS NOT NULL AND status = 'pending'
    DO NOTHING
    RETURNING id`,
  [shopId, customerId, payload.kind, input.contactId, payload, expiresAt(payload, serverReceivedAt)]);
  if (inserted) return { id: inserted.id, created: true };
  const { rows: [existing] } = await client.query<{ id: string }>(
    `SELECT id FROM crm.action_cards WHERE shop_id = $1 AND contact_id = $2 AND status = 'pending'
      AND coalesce(payload->>'actionKey', '') = coalesce($3, '')`, [shopId, input.contactId, actionKey]);
  return { id: existing.id, created: false };
}

/**
 * 만료(M5-R5): 예약 카드는 제안 시각, 날짜 후보가 둘이면 늦은 쪽(D-157), 시각이 없으면 받은 뒤 48시간. 문의 카드는 받은 뒤 48시간.
 * "받은 뒤"는 서버가 받은 때다 — 밀린 연락을 온 때(payload.receivedAt)부터 세면 카드가 생기자마자 만료된다.
 */
export function expiresAt(payload: HomeCardPayload, serverReceivedAt = new Date(payload.receivedAt)): string {
  const received = serverReceivedAt.getTime();
  if (payload.kind === 'inquiry' || payload.pastVisit) return new Date(received + INQUIRY_TTL_MS).toISOString();
  const candidates = payload.timeCheck
    ? [payload.timeCheck.ruleStartAt, payload.timeCheck.modelStartAt].filter((v): v is string => v !== null)
    : payload.startAt === null ? [] : [payload.startAt];
  if (candidates.length === 0) return new Date(received + INQUIRY_TTL_MS).toISOString();
  return new Date(Math.max(...candidates.map((v) => Date.parse(v)))).toISOString();
}

interface HomeRow {
  id: string;
  appointmentId: string | null;
  guestName: string | null;
  appointmentStartAt: string | null;
  cardVersion: number;
  customerDeclined: boolean;
  createdAt: string;
  expiresAt: string;
  payload: HomeCardPayload | ChangeCancelPayload | RevertSmsPayload | NaverFollowUpPayload;
  channel: string | null;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerActive: boolean | null;
  contactName: string | null;
  menuName: string | null;
  menuDurationMin: number | null;
  menuCleanupMin: number | null;
}

/** 대기 목록의 예약·문의 카드. after는 (생긴 시각, id) 커서 — 만료가 지난 카드는 내려가지 않는다(후속 조치는 만료가 없다). */
export async function listHomeCards(
  client: PoolClient, shopId: string, after: { at: string; id: string } | null, limit: number,
): Promise<((HomeCard | CustomerLinkCard | CancelSmsCard | NaverFollowUpCard) & { createdAt: string })[]> {
  const { rows } = await client.query<HomeRow>(`
    SELECT c.id, c.version AS "cardVersion", c.payload, coalesce((c.payload->>'customerDeclined')::boolean, false) AS "customerDeclined",
      to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
      to_char(c.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
      ic.channel, ic.sender_label AS "contactName", u.id AS "customerId", u.name AS "customerName", u.phone AS "customerPhone", u.active AS "customerActive",
      m.name AS "menuName", m.default_duration_min AS "menuDurationMin", m.default_cleanup_min AS "menuCleanupMin",
      c.appointment_id AS "appointmentId", ap.guest_name AS "guestName",
      to_char(ap.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "appointmentStartAt"
    FROM crm.action_cards c
    LEFT JOIN crm.inbound_contact ic ON ic.shop_id = c.shop_id AND ic.id = c.contact_id
    LEFT JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
    LEFT JOIN crm.menu m ON m.shop_id = c.shop_id AND m.id = (c.payload->>'menuId')::uuid
    -- 네이버 후속 조치 카드는 예약을 payload에 둔다(058이 follow_up의 appointment_id 칸을 막는다).
    LEFT JOIN crm.appointment ap ON ap.shop_id = c.shop_id
      AND ap.id = CASE WHEN c.kind = 'follow_up' THEN (c.payload->>'appointmentId')::uuid ELSE c.appointment_id END
    WHERE c.shop_id = $1 AND c.status = 'pending' AND c.kind IN ('booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link', 'booking_revert_sms', 'follow_up')
      -- 손님 묻기 카드는 예약이 아직 손님 없이 예정일 때만(다른 길로 손님을 정했거나 되돌렸으면 뺀다).
      AND (c.kind <> 'customer_link' OR (ap.customer_id IS NULL AND ap.status = 'scheduled'))
      -- 후속 조치는 네이버 카드 이유만 내린다(로그인·2단계는 아직 만드는 곳·화면이 없다).
      AND (c.kind <> 'follow_up' OR c.payload->>'reason' IN ('naver_time_mismatch', 'naver_apply_failed'))
      AND (c.expires_at IS NULL OR c.expires_at > clock_timestamp())
      AND ($2::timestamptz IS NULL OR (c.created_at, c.id) > ($2::timestamptz, $3::uuid))
    ORDER BY c.created_at, c.id LIMIT $4`,
  [shopId, after?.at ?? null, after?.id ?? null, limit]);
  const cards = [];
  for (const row of rows) cards.push({ ...(await toHomeCard(client, shopId, row)), createdAt: row.createdAt });
  return cards;
}

async function toHomeCard(client: PoolClient, shopId: string, row: HomeRow): Promise<HomeCard | CustomerLinkCard | CancelSmsCard | NaverFollowUpCard> {
  const { payload: stored } = row;
  if ((stored as { kind: string }).kind === 'customer_link') return toCustomerLinkCard(client, shopId, row);
  // 되돌리기 취소 문자 카드(D-143): 서버가 그린 문자와 되돌린 예약만.
  if (stored.kind === 'booking_revert_sms') return toCancelSmsCard({ ...row, payload: stored });
  if (stored.kind === 'follow_up') return toNaverFollowUpCard({ ...row, payload: stored });
  if (isChangeCancelKind(stored.kind)) {
    // 변경·취소 카드의 손님은 카드에 붙은 고객(D-147). 네이버 카드는 비어 있어 대상 예약에서 읽는다(customerOf).
    const changeCancel = stored as ChangeCancelPayload;
    return toChangeCancelHomeCard(client, shopId, changeCancel, {
      id: row.id, status: 'pending', cardVersion: row.cardVersion, channel: toChannel(row.channel), receivedAt: changeCancel.receivedAt,
      expiresAt: row.expiresAt, summary: changeCancel.summary, customerDeclined: row.customerDeclined,
      customer: { id: row.customerId, name: row.customerName, phone: row.customerPhone ?? changeCancel.customerPhone, hidden: row.customerActive === false },
    }, row.menuName);
  }
  const payload = stored as HomeCardPayload;
  const customer = row.customerId === null
    ? { id: null, name: payload.customerName, phone: payload.customerPhone, hidden: false }
    : { id: row.customerId, name: row.customerName, phone: row.customerPhone, hidden: row.customerActive === false };
  const base = {
    id: row.id, status: 'pending' as const, cardVersion: row.cardVersion, channel: toChannel(row.channel),
    receivedAt: payload.receivedAt, expiresAt: row.expiresAt, summary: payload.summary, customer, customerDeclined: row.customerDeclined,
  };
  if (payload.kind === 'inquiry') {
    // M5-R10: 물어본 시각에 겹침·영업시간 경고가 없으면 "가능해요", 아니면(시각을 모르면 포함) "다른 시간".
    // ASSUMPTION: 문의에는 메뉴·담당자가 없어 기본 60분·담당자 미지정으로 판정한다. 이미 지난 시각은 "다른 시간"으로 본다.
    const warnings = payload.askedStartAt === null || Date.parse(payload.askedStartAt) <= Date.now() ? null
      : await slotWarnings(client, shopId, { start: new Date(payload.askedStartAt), durationMin: DEFAULT_DURATION_MIN, staffId: null, cleanupMin: 0 });
    const card: InquiryCard = {
      ...base, kind: 'inquiry', askedStartAt: payload.askedStartAt, relayed: payload.relayed === true,
      suggestedReply: warnings !== null && warnings.length === 0 ? 'available' : 'other_time',
    };
    return card;
  }
  const durationMin = payload.durationMin ?? row.menuDurationMin ?? DEFAULT_DURATION_MIN;
  const warnings = payload.startAt === null || payload.timeCheck !== null ? []
    : (await slotWarnings(client, shopId, { start: new Date(payload.startAt), durationMin, staffId: null, cleanupMin: row.menuCleanupMin ?? 0 }))
      .filter(isSlotWarning);
  const nameMismatch = await nameMismatchOf(client, shopId,
    { contactChannel: row.channel, contactName: row.contactName, customerId: row.customerId, rosterName: row.customerName });
  const card: BookingCard = {
    ...base, kind: 'booking_registration', nameMismatch, startAt: payload.startAt, durationMin: payload.durationMin,
    menu: payload.menuId !== null && row.menuName !== null ? { id: payload.menuId, name: row.menuName } : null,
    menuCheck: payload.menuCheck, menuText: payload.menuText, timeCheck: payload.timeCheck, warnings, pastVisit: payload.pastVisit === true,
    // ST-M5-12·13: 경고 없음, 메뉴 말고 빈 칸 없음, 메뉴 확인 없음(D-155), 날짜 후보 하나. 수락 때 잠금 안에서 다시 판정한다.
    // ASSUMPTION: 숨긴 고객의 카드는 "되살린다" 안내(M5-R6)를 봐야 해서 바로 수락에서 뺀다.
    // ASSUMPTION: 다녀간 예약은 기록 카드라 폰 알림 [수락]에서 뺀다(카드에서 [다녀간 예약으로 기록]).
    quickAcceptable: payload.pastVisit !== true && warnings.length === 0 && payload.timeCheck === null && payload.startAt !== null && !payload.menuCheck
      && customer.name !== null && customer.phone !== null && !customer.hidden && nameMismatch === null,
  };
  return card;
}

// 아직 없는 예약의 판정은 겹침·영업시간 네 가지만 나온다(되돌리기·문자 경고는 저장된 예약에만 있다).
const SLOT_CODES = new Set(['OVERLAP_APPOINTMENT', 'OVERLAP_BLOCK', 'OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY']);
const isSlotWarning = (w: { code: string }): w is BookingWarningItem => SLOT_CODES.has(w.code);

/** 받은 연락의 채널 → 카드 채널. 원장 목소리 녹음(voice)과 원장 명령 카드는 null(계약 CardChannel). */
function toChannel(channel: string | null): CardChannel {
  return channel === 'sms' || channel === 'call' || channel === 'naver' || channel === 'naver_talktalk' || channel === 'kakao'
    ? channel : null;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const isInstant = (v: unknown): v is string => typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v));
const isInstantOrNull = (v: unknown) => v === null || isInstant(v);
const isText = (v: unknown, max: number) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
/** 같은 시각이 다른 글자(+09:00 / Z)로 와도 하나로 보이게 UTC ISO로 맞춘다(웹이 글자로 비교한다). */
const canon = (v: string | null) => (v === null ? null : new Date(v).toISOString());

/** 저장 전 모양 검사. 손님 번호는 숫자만 남긴다(고객 쓰기와 같은 정규화). */
/** 카드 payload 검사·정리. 판정 작업자가 대기 카드를 고칠 때도 같은 검사를 쓴다. */
export function readPayload(raw: HomeCardPayload): HomeCardPayload {
  if (!raw || typeof raw !== 'object') throw badCard('payload');
  const name = raw.customerName === null ? null : isText(raw.customerName, 50) ? raw.customerName.trim() : undefined;
  if (name === undefined) throw badCard('customerName');
  let phone: string | null = null;
  if (raw.customerPhone !== null) {
    const result = typeof raw.customerPhone === 'string' ? normalizePhone(raw.customerPhone) : null;
    if (!result?.ok) throw badCard('customerPhone');
    phone = result.phone;
  }
  if (!isText(raw.summary, 200)) throw badCard('summary');
  if (!isInstant(raw.receivedAt)) throw badCard('receivedAt');
  const common = { summary: raw.summary.trim(), receivedAt: canon(raw.receivedAt)!, customerName: name, customerPhone: phone };
  if (raw.kind === 'inquiry') {
    if (!isInstantOrNull(raw.askedStartAt)) throw badCard('askedStartAt');
    if (raw.request !== undefined && raw.request !== 'change' && raw.request !== 'cancel') throw badCard('request');
    return { kind: 'inquiry', ...common, askedStartAt: canon(raw.askedStartAt), ...raw.request && { request: raw.request }, ...raw.relayed === true && { relayed: true } };
  }
  if (raw.kind !== 'booking_registration') throw badCard('kind');
  if (!isInstantOrNull(raw.startAt)) throw badCard('startAt');
  if (raw.durationMin !== null && !(Number.isInteger(raw.durationMin) && raw.durationMin >= 5 && raw.durationMin <= 600)) throw badCard('durationMin');
  if (raw.menuId !== null && !(typeof raw.menuId === 'string' && UUID.test(raw.menuId))) throw badCard('menuId');
  if (raw.menuText !== null && !isText(raw.menuText, 100)) throw badCard('menuText');
  if (typeof raw.menuCheck !== 'boolean') throw badCard('menuCheck');
  if (raw.pastVisit !== undefined && typeof raw.pastVisit !== 'boolean') throw badCard('pastVisit');
  if (raw.consult !== undefined && typeof raw.consult !== 'boolean') throw badCard('consult');
  const tc = raw.timeCheck;
  if (tc !== null && !(tc && isInstantOrNull(tc.ruleStartAt) && isInstantOrNull(tc.modelStartAt) && (tc.ruleStartAt ?? tc.modelStartAt) !== null)) {
    throw badCard('timeCheck');
  }
  const menuText = raw.menuText === null ? null : raw.menuText.trim();
  return {
    kind: 'booking_registration', ...common, startAt: tc === null ? canon(raw.startAt) : null, durationMin: raw.durationMin,
    menuId: raw.menuId, menuText,
    // D-163·D-164: 못 맞춘 시술명(메뉴 없음 + 적힌 이름)은 보낸 쪽 표시와 상관없이 "메뉴 확인" 대상이다.
    menuCheck: raw.menuCheck || (raw.menuId === null && menuText !== null),
    timeCheck: tc === null ? null : { ruleStartAt: canon(tc.ruleStartAt), modelStartAt: canon(tc.modelStartAt) },
    // 다녀간 예약은 시각이 정해진 카드만(시각 확인 카드는 원장이 고를 때까지 다녀갔는지 모른다).
    ...(raw.pastVisit === true && tc === null && raw.startAt !== null && { pastVisit: true }),
    // 상담 표시는 메뉴도 시술명도 비었을 때만 뜻이 있다(다른 메뉴가 잡히면 지운다).
    ...(raw.consult === true && raw.menuId === null && menuText === null && { consult: true }),
  };
}

function badCard(field: string): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '카드 내용을 확인해 주세요.', { fields: [{ field, code: 'INVALID' }] });
}

/** 손님 묻기 카드(A8 N-R6). 후보는 만들 때 고른 같은 이름의 고객 가운데 지금도 숨기지 않은 고객(최대 5). */
async function toCustomerLinkCard(client: PoolClient, shopId: string, row: HomeRow): Promise<CustomerLinkCard> {
  const payload = row.payload as unknown as { summary: string; receivedAt: string; candidateCustomerIds?: string[] };
  const { rows: candidates } = await client.query<{ id: string; name: string; phoneTail: string | null }>(`
    SELECT id, name, right(phone, 4) AS "phoneTail" FROM crm.customer
     WHERE shop_id = $1 AND id = ANY($2::uuid[]) AND active ORDER BY name, id LIMIT 5`, [shopId, payload.candidateCustomerIds ?? []]);
  return {
    id: row.id, kind: 'customer_link', status: 'pending', cardVersion: row.cardVersion, summary: payload.summary, receivedAt: payload.receivedAt,
    appointmentId: row.appointmentId!, guestName: row.guestName!, startAt: row.appointmentStartAt!, candidates, expiresAt: row.expiresAt,
  };
}
