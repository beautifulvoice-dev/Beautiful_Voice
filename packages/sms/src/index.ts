export type SmsTemplateSlot = 'pre_visit' | 'post_session' | 'post_amount' | 'post_general' | 'confirm_booking' | 'confirm_change' | 'confirm_cancel';

export const VARIABLE_KEYS = {
  '고객 이름': 'customerName',
  '매장 이름': 'shopName',
  '예약 날짜·시간': 'appointmentStart',
  '메뉴': 'menuName',
  '매장 위치·링크': 'shopLocation',
  '횟수권 이름': 'passName',
  '오늘 차감 금액': 'deductedAmount',
  '지갑 잔액': 'walletBalance',
  '오늘 차감 횟수': 'deductedSessions',
  '남은 횟수': 'remainingSessions',
  '원장 연락 번호': 'ownerContactPhone',
} as const;
export type VariableName = keyof typeof VARIABLE_KEYS;
export type VariableKey = (typeof VARIABLE_KEYS)[VariableName];
type NumericKey = 'deductedAmount' | 'walletBalance' | 'deductedSessions' | 'remainingSessions';
export type SmsTemplateValues = Partial<
  Record<Exclude<VariableKey, NumericKey | 'appointmentStart'>, string | null>
  & Record<NumericKey, number | null>
  & { appointmentStart: Date | null; timezone: string }
>;

const COMMON: readonly VariableKey[] = ['customerName', 'shopName', 'shopLocation', 'appointmentStart', 'menuName', 'ownerContactPhone'];
const BALANCES: readonly VariableKey[] = ['passName', 'walletBalance', 'remainingSessions'];
export const ALLOWED: Readonly<Record<SmsTemplateSlot, readonly VariableKey[]>> = {
  pre_visit: [...COMMON, ...BALANCES],
  post_session: [...COMMON, ...BALANCES, 'deductedSessions'],
  post_amount: [...COMMON, ...BALANCES, 'deductedAmount'],
  post_general: COMMON,
  confirm_booking: COMMON,
  // 확정 문구 변수는 매장 이름·고객 이름·예약 날짜·시간 셋(2.6.2 웹 명세 2.7, 예약 확정 틀과 같은 셋).
  confirm_change: ['shopName', 'customerName', 'appointmentStart'],
  // 취소 확정 문자(D-143 되돌리기 취소 문자 카드, M7-R15). 변경 확정과 같은 셋.
  confirm_cancel: ['shopName', 'customerName', 'appointmentStart'],
};

const SMS_MAX_BYTES = 90;
const BODY_MAX_BYTES = 2000;
const LMS_TITLE_MAX_BYTES = 40;
const NUMBER = new Intl.NumberFormat('ko-KR');
// 모든 문자 끝에 서버가 붙이는 꼬리말(M7-R1·D-38). 양식에서 지울 수 없고 길이에 들어간다.
// ASSUMPTION: 줄바꿈 한 번 뒤 "문의 010-0000-0000". 정본은 "끝에 붙인다"만 정했다.
const footer = (phone: string) => `\n문의 ${phone}`;
// 양식 저장 때는 번호를 모르므로 가장 긴 꼴(하이픈 포함 13자)로 길이를 검사한다.
const LONGEST_FOOTER = footer('000-0000-0000');

export type TemplateError =
  | { code: 'EMPTY_BODY' | 'MISSING_TITLE' }
  | { code: 'INVALID_BRACES' | 'UNSUPPORTED_CHAR'; index: number; field: 'body' | 'title' }
  | { code: 'UNKNOWN_VARIABLE' | 'DISALLOWED_VARIABLE' | 'MISSING_VARIABLE' | 'INVALID_VARIABLE_VALUE'; variable: string; index: number }
  | { code: 'BODY_TOO_LONG'; field: 'body' | 'title'; index: number; byteLength: number; maxBytes: number };
export type Result<T> = { ok: true; value: T } | { ok: false; error: TemplateError };
type Token = { literal: string } | { key: VariableKey; name: VariableName; index: number };

/** Errors identify UTF-16 offsets in the text the editor or preview displays. */
export function validateSmsTemplate(slot: SmsTemplateSlot, body: string): Result<{ byteLength: number }> {
  const parsed = readTemplate(slot, body);
  if (!parsed.ok) return parsed;
  const withFooter = measureText(body + LONGEST_FOOTER, 'body', BODY_MAX_BYTES);
  if (withFooter.ok) return { ok: true, value: { byteLength: withFooter.value } };
  return withFooter.error.code === 'BODY_TOO_LONG'
    ? { ok: false, error: { ...withFooter.error, index: Math.min(withFooter.error.index, body.length) } }
    : withFooter;
}

export type RenderedSms = {
  body: string;
  byteLength: number;
  negativeBalances: ('walletBalance' | 'remainingSessions')[];
} & ({ messageType: 'SMS' } | { messageType: 'LMS'; title: string });

const VISIT_THANKS = '[{매장 이름}] {고객 이름}님, 방문 감사합니다.';
/** 정본 부록 91.1 기본 문구(D-96·D-116). 031 `crm.default_sms_templates()`와 같아야 한다(a1-open-shop-db 테스트가 비교). */
export const DEFAULT_SMS_TEMPLATES: Readonly<Record<SmsTemplateSlot, string>> = {
  pre_visit: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.',
  post_session: VISIT_THANKS,
  post_amount: VISIT_THANKS,
  post_general: VISIT_THANKS,
  // 등록 확정 문자(M7-F1, S5-R1). 매장 양식 칸은 아직 없다(M7-F10) — 서버가 이 기본 문구로 보낸다.
  confirm_booking: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약되었습니다. 감사합니다.',
  // 변경 확정 문자(M7-R10, D-79·D-160). 064 `crm.default_sms_templates()`와 같다.
  confirm_change: '[{매장 이름}] {고객 이름}님, 예약이 {예약 날짜·시간}으로 변경되었습니다.',
  // 취소 확정 문자(부록 91.1 확정(취소), D-143). 073 `crm.default_sms_templates()`와 같다.
  confirm_cancel: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 예약이 취소되었습니다.',
};

/** Use the same renderer for a preview and for rendering immediately before queueing. */
export function renderSmsTemplate(slot: SmsTemplateSlot, body: string, values: SmsTemplateValues): Result<RenderedSms> {
  const parsed = readTemplate(slot, body);
  if (!parsed.ok) return parsed;
  // D-123: 메뉴가 빈 예약에 `{메뉴}` 양식이 걸리면 그 문자만 기본 문구로. 기본 문구엔 `{메뉴}`가 없어 한 번만 돈다.
  if (!values.menuName?.trim() && parsed.value.tokens.some((token) => 'key' in token && token.key === 'menuName')) {
    return renderSmsTemplate(slot, DEFAULT_SMS_TEMPLATES[slot], values);
  }
  let rendered = '';
  const negativeBalances = new Set<'walletBalance' | 'remainingSessions'>();
  for (const token of parsed.value.tokens) {
    if ('literal' in token) {
      rendered += token.literal;
      continue;
    }
    const value = values[token.key];
    if (value == null || (typeof value === 'string' && !value.trim())) {
      return { ok: false, error: { code: 'MISSING_VARIABLE', variable: token.name, index: token.index } };
    }
    const formatted = formatValue(token.key, value, values.timezone);
    if (formatted === null) {
      return { ok: false, error: { code: 'INVALID_VARIABLE_VALUE', variable: token.name, index: token.index } };
    }
    if ((token.key === 'walletBalance' || token.key === 'remainingSessions') && typeof value === 'number' && value < 0) {
      negativeBalances.add(token.key);
    }
    rendered += formatted;
  }
  // 원장 연락 번호가 없으면 어떤 문자도 만들지 않는다(M7-R14·D-73). 이유는 빠진 변수와 같게 돌려준다.
  const owner = { variable: '원장 연락 번호', index: body.length };
  if (!values.ownerContactPhone?.trim()) return { ok: false, error: { code: 'MISSING_VARIABLE', ...owner } };
  const ownerPhone = formatValue('ownerContactPhone', values.ownerContactPhone);
  if (ownerPhone === null) return { ok: false, error: { code: 'INVALID_VARIABLE_VALUE', ...owner } };
  rendered += footer(ownerPhone);
  const measured = measureText(rendered, 'body', BODY_MAX_BYTES);
  if (!measured.ok) return measured;
  const result = { body: rendered, byteLength: measured.value, negativeBalances: [...negativeBalances] };
  if (result.byteLength <= SMS_MAX_BYTES) return { ok: true, value: { ...result, messageType: 'SMS' } };

  // ASSUMPTION: Keep the LMS title at 40 encoded bytes until the provider limit is confirmed.
  const shopName = values.shopName?.trim();
  if (!shopName) {
    return { ok: false, error: { code: 'MISSING_TITLE' } };
  }
  const titleSample = Array.from(shopName).slice(0, LMS_TITLE_MAX_BYTES).join('');
  const measuredTitle = measureText(titleSample, 'title', LMS_TITLE_MAX_BYTES);
  let title = titleSample;
  if (!measuredTitle.ok) {
    if (measuredTitle.error.code !== 'BODY_TOO_LONG') return measuredTitle;
    title = titleSample.slice(0, measuredTitle.error.index);
  }
  return { ok: true, value: { ...result, messageType: 'LMS', title } };
}

function readTemplate(slot: SmsTemplateSlot, body: string): Result<{ tokens: Token[]; byteLength: number }> {
  if (!body.trim()) return { ok: false, error: { code: 'EMPTY_BODY' } };
  const measured = measureText(body, 'body', BODY_MAX_BYTES);
  if (!measured.ok) return measured;
  const tokens: Token[] = [];
  let offset = 0;
  for (const match of body.matchAll(/\{\{|\}\}|\{[^{}]*\}|[{}]/gu)) {
    const index = match.index;
    const [text] = match;
    if (index > offset) tokens.push({ literal: body.slice(offset, index) });
    offset = index + text.length;
    if (text === '{{' || text === '}}') {
      tokens.push({ literal: text[0]! });
      continue;
    }
    if (text.length === 1) return { ok: false, error: { code: 'INVALID_BRACES', field: 'body', index } };
    const name = text.slice(1, -1);
    if (!Object.hasOwn(VARIABLE_KEYS, name)) return { ok: false, error: { code: 'UNKNOWN_VARIABLE', variable: name, index } };
    const key = VARIABLE_KEYS[name as VariableName];
    if (!ALLOWED[slot].includes(key)) {
      return { ok: false, error: { code: 'DISALLOWED_VARIABLE', variable: name, index } };
    }
    tokens.push({ key, name: name as VariableName, index });
  }
  if (offset < body.length) tokens.push({ literal: body.slice(offset) });
  return { ok: true, value: { tokens, byteLength: measured.value } };
}

function formatValue(key: VariableKey, value: string | number | Date, timezone = 'Asia/Seoul'): string | null {
  switch (key) {
    case 'appointmentStart': {
      if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return null;
      let time: Intl.DateTimeFormat;
      try {
        time = new Intl.DateTimeFormat('ko-KR', {
          timeZone: timezone, month: 'numeric', day: 'numeric', weekday: 'short',
          hour: 'numeric', minute: 'numeric', hourCycle: 'h23', numberingSystem: 'latn',
        });
      } catch (error) {
        if (error instanceof RangeError) return null;
        throw error;
      }
      const parts = Object.fromEntries(time.formatToParts(value).map(({ type, value: part }) => [type, part]));
      const hour = Number(parts.hour);
      const minute = Number(parts.minute);
      const period = hour < 12 ? '오전' : '오후';
      return `${parts.month}월 ${parts.day}일(${parts.weekday}) ${period} ${hour % 12 || 12}시${minute ? ` ${minute}분` : ''}`;
    }
    case 'deductedAmount':
    case 'walletBalance':
    case 'deductedSessions':
    case 'remainingSessions': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
      if ((key === 'deductedAmount' || key === 'deductedSessions') && value <= 0) return null;
      return NUMBER.format(value) + (key === 'deductedAmount' || key === 'walletBalance' ? '원' : '회');
    }
    case 'ownerContactPhone': {
      // 숫자만 저장된 번호(034 CHECK)를 읽기 쉽게: 01000000000 → 010-0000-0000, 0200000000 → 02-0000-0000.
      if (typeof value !== 'string' || !/^0\d{8,10}$/u.test(value)) return null;
      return value.startsWith('02')
        ? value.replace(/^(02)(\d{3,4})(\d{4})$/u, '$1-$2-$3')
        : value.replace(/^(\d{3})(\d{3,4})(\d{4})$/u, '$1-$2-$3');
    }
    default:
      return typeof value === 'string' ? value : null;
  }
}

let koreanPlane: Set<string> | undefined;

function ksX1001Characters(): Set<string> {
  if (koreanPlane) return koreanPlane;
  const decoder = new TextDecoder('euc-kr');
  const pair = new Uint8Array(2);
  // Preserve the existing codec's two registered characters absent from some ICU tables.
  const characters = new Set(['€', '®']);
  for (let lead = 0xa1; lead <= 0xfe; lead++) {
    pair[0] = lead;
    for (let trail = 0xa1; trail <= 0xfe; trail++) {
      pair[1] = trail;
      const character = decoder.decode(pair);
      const code = character.charCodeAt(0);
      if (character.length === 1 && code !== 0xfffd && !(code >= 0xe000 && code <= 0xf8ff)) characters.add(character);
    }
  }
  koreanPlane = characters;
  return characters;
}

function measureText(text: string, field: 'body' | 'title', maxBytes: number): Result<number> {
  let index = 0;
  let bytes = 0;
  let overflow: number | undefined;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (code > 0 && code <= 0x7f) {
      bytes += 1;
    } else {
      if (!ksX1001Characters().has(character)) {
        return { ok: false, error: { code: 'UNSUPPORTED_CHAR', index, field } };
      }
      bytes += 2;
    }
    if (bytes > maxBytes && overflow === undefined) overflow = index;
    index += character.length;
  }
  return overflow === undefined
    ? { ok: true, value: bytes }
    : { ok: false, error: { code: 'BODY_TOO_LONG', field, index: overflow, byteLength: bytes, maxBytes } };
}
