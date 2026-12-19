import type {
  AppCall, AppCallResponse, AppContactResult, AppContactsResponse, AppTextContact, AppUploadRejectCode,
} from '@bv/contracts';
import { createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { recordFlowEvent } from '../common/action-log';
import { lockShopWrites } from '../common/shop-lock';

// 앱 수집 올리기(#297 가4·가5, app-uplink.openapi.yaml). 받은 것은 crm.inbound_contact(049·056)에 한 줄씩 넣는다.
// 원본 칸은 넣은 뒤 못 바꾸므로 DB 검사와 같은 규칙을 먼저 본다 — 한 건이 DB에서 깨지면 묶음 전체가 되돌려지기 때문이다.
// 요청 모양이 틀리면 422(묶음 전체), 값 규칙만 어긴 건은 그 건만 rejected(rejectCode)다.

export const MAX_CONTACTS = 50;
const MAX_TEXT = 20_000;
const MAX_LABEL = 80;
const FUTURE_SKEW_MS = 10 * 60_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const MAX_CALL_MS = 24 * 60 * 60_000;
/** 다른 길로 온 같은 글을 한 건으로 보는 창(v2.6.2 agent 명세 180초). */
const DEDUPE_WINDOW_MS = 180_000;
const CHANNELS = ['sms', 'kakao', 'naver'] as const;
const TRANSPORTS = ['sms', 'mms', 'rcs'] as const;
const CAPTURE_PATHS = ['notification', 'sms_inbox', 'rcs_store', 'share'] as const;
const DIRECTIONS = ['inbound', 'outbound'] as const;
const OUTCOMES = ['answered', 'missed', 'rejected'] as const;

type FieldError = { field: string; code: string };
type Uploaded = { clientContactId: string; result: AppContactResult['result']; contactId: string | null; rejectCode?: AppUploadRejectCode };
/** 넣을 한 줄. 거절할 건은 rejectCode만. */
type Row = {
  clientContactId: string; channel: 'sms' | 'kakao' | 'naver' | 'call'; transport: string | null; direction: string;
  capturePath: string; occurredAt: string; phone: string | null; label: string | null; text: string | null;
  durationMs: number | null; saved: boolean; rejectCode?: AppUploadRejectCode;
};

export function parseContacts(body: unknown, now: number): Row[] {
  const errors: FieldError[] = [];
  const list = isObject(body) && onlyKeys(body, ['contacts']) ? body.contacts : undefined;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CONTACTS) throw invalid([{ field: 'contacts', code: 'INVALID' }]);
  const rows = list.map((item, index) => {
    const at = `contacts[${index}]`;
    if (!isObject(item) || !onlyKeys(item, ['clientContactId', 'channel', 'transport', 'direction', 'capturePath', 'occurredAt',
      'counterpartPhone', 'senderLabel', 'text', 'isSavedContact'])) {
      errors.push({ field: at, code: 'INVALID' });
      return null;
    }
    const contact = item as Partial<AppTextContact>;
    const base = common(contact, at, errors);
    const channel = oneOf(contact.channel, CHANNELS, `${at}.channel`, errors);
    const transport = contact.transport === null ? null : oneOf(contact.transport, TRANSPORTS, `${at}.transport`, errors);
    const capturePath = oneOf(contact.capturePath, CAPTURE_PATHS, `${at}.capturePath`, errors);
    if (typeof contact.text !== 'string' || contact.text.length === 0) errors.push({ field: `${at}.text`, code: 'INVALID' });
    if (!base || !channel || transport === undefined || !capturePath || typeof contact.text !== 'string') return null;
    const row: Row = { ...base, channel, transport, capturePath, text: contact.text, durationMs: null };
    row.rejectCode = rejectCode(row, now)
      ?? (transport !== null && channel !== 'sms' ? 'TRANSPORT_CHANNEL_MISMATCH' : undefined)
      ?? ([...contact.text].length > MAX_TEXT ? 'TEXT_TOO_LONG' : undefined);
    return row;
  });
  if (errors.length > 0) throw invalid(errors);
  return rows as Row[];
}

export function parseCall(body: unknown, now: number): Row {
  const errors: FieldError[] = [];
  if (!isObject(body) || !onlyKeys(body, ['clientContactId', 'direction', 'outcome', 'occurredAt', 'durationMs',
    'counterpartPhone', 'senderLabel', 'isSavedContact'])) throw invalid([{ field: 'body', code: 'INVALID' }]);
  const call = body as Partial<AppCall>;
  const base = common(call, 'body', errors);
  // outcome은 칸 없이 검사만 한다(#297 답변). 부재중·거절은 길이 0, 녹음 없음으로 남는다.
  const outcome = oneOf(call.outcome, OUTCOMES, 'outcome', errors);
  const durationMs = call.durationMs;
  if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 0 || durationMs > MAX_CALL_MS) {
    errors.push({ field: 'durationMs', code: 'INVALID' });
  }
  if (errors.length > 0 || !base) throw invalid(errors);
  const row: Row = {
    ...base, channel: 'call', transport: null, capturePath: 'call_event', text: null,
    durationMs: outcome === 'answered' ? durationMs as number : 0,
  };
  row.rejectCode = rejectCode(row, now);
  return row;
}

/** 묶음의 건마다 넣거나(accepted) 이미 받은 것을 알아본다. 같은 트랜잭션 안이라 앞 건과 같은 글도 duplicate가 된다. */
export async function saveContacts(
  client: PoolClient, shopId: string, sessionId: string | null, rows: Row[], dedupeKey: Buffer | null,
): Promise<AppContactsResponse> {
  // 조회 뒤 넣기 사이에 다른 요청(다른 키·다른 길)이 같은 글을 넣지 못하게 매장 쓰기 잠금 안에서 한다.
  await lockShopWrites(client, shopId);
  const results: Uploaded[] = [];
  for (const row of rows) results.push(await save(client, shopId, sessionId, row, dedupeKey));
  return { results: results.map(stripEmptyCode) };
}

export async function saveCall(client: PoolClient, shopId: string, sessionId: string | null, row: Row): Promise<AppCallResponse> {
  await lockShopWrites(client, shopId);
  const { result, contactId, rejectCode } = await save(client, shopId, sessionId, row, null);
  return stripEmptyCode({ result, contactId, rejectCode });
}

/**
 * 매장별 합치기 키. 서버 비밀 키 하나에서 매장마다 다른 키를 만든다(056 dedupe_hmac: "매장별 비밀 키로 서버가 만든 HMAC").
 * ASSUMPTION: 비밀 키(BV_CONTACT_DEDUPE_KEY)가 없으면 다른 길 합치기를 끈다 — clientContactId 중복은 여전히 막힌다.
 */
export function shopDedupeKey(shopId: string, secret = process.env.BV_CONTACT_DEDUPE_KEY): Buffer | null {
  if (!secret) return null;
  return createHmac('sha256', secret).update(`inbound-contact-dedupe:${shopId}`).digest();
}

/**
 * 같은 글의 지문: 방향·채널·상대(번호, 없으면 표시 이름)·다듬은 본문·180초 칸. 칸 경계를 넘는 것은 앞뒤 칸으로 찾고,
 * 실제 시각 차이(±180초)로 한 번 더 거른다. 번호도 이름도 없는 글(익명)은 지문을 만들지 않는다 — 다른 사람의 같은 글을 합치지 않게.
 */
export function dedupeHmacs(key: Buffer, row: Row): { own: Buffer; neighbors: Buffer[] } | null {
  if (row.phone === null && row.label === null) return null;
  const slot = Math.floor(Date.parse(row.occurredAt) / DEDUPE_WINDOW_MS);
  const who = row.phone ?? `label:${row.label}`;
  const body = (row.text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const mac = (s: number) => createHmac('sha256', key).update([row.direction, row.channel, who, body, s].join('\u0000')).digest();
  return { own: mac(slot), neighbors: [mac(slot - 1), mac(slot + 1)] };
}

async function save(client: PoolClient, shopId: string, sessionId: string | null, row: Row, key: Buffer | null): Promise<Uploaded> {
  const id = row.clientContactId;
  if (row.rejectCode) return { clientContactId: id, result: 'rejected', contactId: null, rejectCode: row.rejectCode };
  const known = await findByClientId(client, shopId, id);
  if (known) return known;
  const hmacs = key && row.text !== null ? dedupeHmacs(key, row) : null;
  if (hmacs) {
    const same = await findByHmac(client, shopId, id, [hmacs.own, ...hmacs.neighbors], row.occurredAt);
    if (same) return same;
  }
  const { rows: [inserted] } = await client.query<{ id: string; traceId: string }>(`
    INSERT INTO crm.inbound_contact (shop_id, session_id, client_contact_id, channel, occurred_at, counterpart_phone, duration_ms,
      raw_text, direction, transport, capture_path, is_saved_contact, sender_label, dedupe_hmac)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    ON CONFLICT DO NOTHING
    RETURNING id, trace_id AS "traceId"`,
  [shopId, sessionId, id, row.channel, row.occurredAt, row.phone, row.durationMs, row.text, row.direction, row.transport,
    row.capturePath, row.saved, row.label, hmacs?.own ?? null]);
  if (inserted) {
    // A10 기록 사슬의 첫 고리(AC-LOG-1·2). 새로 넣은 줄에만 남긴다 — 재전송·다른 길 중복·말소 뒤 재업로드는 사건이 없어
    // 같은 연락의 "받음"은 늘 한 번이고 trace도 처음 것 하나다. 이름·번호·본문은 넣지 않는다(참조만).
    await recordFlowEvent(client, shopId, inserted.traceId, { eventType: 'contact.received', resultCode: 'stored' }, {
      actor: 'system', channel: row.channel, target: { kind: 'contact', id: inserted.id }, contactId: inserted.id,
    });
    return { clientContactId: id, result: 'accepted', contactId: inserted.id };
  }
  // 다른 요청이 같은 키·같은 글을 먼저 넣었다(동시 재전송). 그 줄을 다시 찾는다.
  return await findByClientId(client, shopId, id)
    ?? (hmacs && await findByHmac(client, shopId, id, [hmacs.own], row.occurredAt))
    ?? { clientContactId: id, result: 'duplicate', contactId: null };
}

async function findByClientId(client: PoolClient, shopId: string, clientContactId: string): Promise<Uploaded | null> {
  const { rows: [row] } = await client.query<{ id: string; erased: boolean }>(
    'SELECT id, erased_at IS NOT NULL AS erased FROM crm.inbound_contact WHERE shop_id = $1 AND client_contact_id = $2',
    [shopId, clientContactId]);
  return row ? known(clientContactId, row) : null;
}

async function findByHmac(
  client: PoolClient, shopId: string, clientContactId: string, hmacs: Buffer[], occurredAt: string,
): Promise<Uploaded | null> {
  const { rows: [row] } = await client.query<{ id: string; erased: boolean }>(
    `SELECT id, erased_at IS NOT NULL AS erased FROM crm.inbound_contact
      WHERE shop_id = $1 AND dedupe_hmac = ANY($2::bytea[])
        AND occurred_at BETWEEN $3::timestamptz - interval '180 seconds' AND $3::timestamptz + interval '180 seconds'
      ORDER BY received_at LIMIT 1`, [shopId, hmacs, occurredAt]);
  return row ? known(clientContactId, row) : null;
}

function known(clientContactId: string, row: { id: string; erased: boolean }): Uploaded {
  return row.erased
    ? { clientContactId, result: 'erased', contactId: null }
    : { clientContactId, result: 'duplicate', contactId: row.id };
}

/** 글·통화 공통 칸. 번호·이름·시각은 값 규칙(건 거절), 나머지는 모양(422). */
function common(item: Partial<AppTextContact & AppCall>, at: string, errors: FieldError[]) {
  const id = item.clientContactId;
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) errors.push({ field: `${at}.clientContactId`, code: 'INVALID' });
  const direction = oneOf(item.direction, DIRECTIONS, `${at}.direction`, errors);
  if (typeof item.occurredAt !== 'string') errors.push({ field: `${at}.occurredAt`, code: 'INVALID' });
  if (item.counterpartPhone !== null && typeof item.counterpartPhone !== 'string') errors.push({ field: `${at}.counterpartPhone`, code: 'INVALID' });
  if (item.senderLabel !== null && typeof item.senderLabel !== 'string') errors.push({ field: `${at}.senderLabel`, code: 'INVALID' });
  if (typeof item.isSavedContact !== 'boolean') errors.push({ field: `${at}.isSavedContact`, code: 'INVALID' });
  if (typeof id !== 'string' || !direction || typeof item.occurredAt !== 'string' || typeof item.isSavedContact !== 'boolean') return null;
  return {
    clientContactId: id, direction, occurredAt: item.occurredAt,
    phone: item.counterpartPhone ?? null, label: item.senderLabel ?? null, saved: item.isSavedContact,
  };
}

function rejectCode(row: Row, now: number): AppUploadRejectCode | undefined {
  const at = Date.parse(row.occurredAt);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(row.occurredAt) || Number.isNaN(at) || at > now + FUTURE_SKEW_MS || at < now - MAX_AGE_MS) {
    return 'OCCURRED_AT_RANGE';
  }
  if (row.phone !== null && !/^[0-9]{8,12}$/.test(row.phone)) return 'PHONE_FORMAT';
  if (row.label !== null && (row.label.length === 0 || [...row.label].length > MAX_LABEL)) return 'LABEL_TOO_LONG';
  return undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, errors: FieldError[]): T | undefined {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  errors.push({ field, code: 'INVALID' });
  return undefined;
}

function stripEmptyCode<T extends { rejectCode?: AppUploadRejectCode }>(item: T): T {
  if (item.rejectCode === undefined) delete item.rejectCode;
  return item;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
}

function invalid(fields: FieldError[]): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '올린 내용의 모양을 확인해 주세요.', { fields });
}
