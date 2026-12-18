// B3(S01) 문자·통화 공통 판정 결과 — 모델이 낸 답의 계약. 문자 판정(S04)과 통화 판정(S10)이 같은 검사기를 쓴다.
// 모델은 "읽은 것"만 낸다. 손님 찾기·날짜 계산·겹침·카드 종류(처리 길)는 서버 코드가 정한다(M4-R1, S2-R3).
// - 예약과 무관하면 actions는 빈 배열이다(M4-R2). 애매하면 문의나 예약으로 낸다(M4-R7).
// - 모르는 단서는 지어 채우지 않고 null로 낸다(M4-R8·R9). 칸을 빼지 않는다.
// - key는 한 판정 안에서 항목을 나누는 이름이다. 카드 ID·중복 처리는 서버가 연락 ID와 함께 정한다.
// - target은 변경·취소 대상을 찾을 단서만 담는다. 실제 예약 ID는 서버가 확인한다.
// - 12/09에는 등록·문의만 카드로 잇고, 변경·취소는 형식만 열어 둔다(ST-M4-4).
// - 12/18 맥락 칸 셋(에이전트 설계 4-4절): 어느 대기 카드·예정 예약 이야기인지(refersTo), 합의 단계(agreement),
//   대화가 끝났는지(threadState). 모델은 서버가 붙여 준 짧은 이름(c1·b1)만 보고, 실제 ID는 서버가 바꿔 끼운다.
// 형식이 어긋난 답은 판정 실패로 보고 재시도한다(ST-M4-33). 오류에는 칸 이름과 규칙 코드만 담아 손님 글이 로그에 새지 않는다.

export const JUDGMENT_KINDS = ['booking_create', 'booking_change', 'booking_cancel', 'inquiry'] as const;
export type JudgmentKind = (typeof JUDGMENT_KINDS)[number];

/** 합의 단계. requested 손님이 원함 · proposed 원장이 제안하고 답을 기다림 · agreed 양쪽이 같은 시각에 합의 · declined 거절·없던 일. */
export const JUDGMENT_AGREEMENTS = ['requested', 'proposed', 'agreed', 'declined'] as const;
export type JudgmentAgreement = (typeof JUDGMENT_AGREEMENTS)[number];

/** 대화 상태. open 답을 기다리는 중 · closed 합의나 거절로 끝남 · none 예약과 무관한 흐름. */
export const THREAD_STATES = ['open', 'closed', 'none'] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export interface JudgmentTarget {
  whenText: string | null;
  date: string | null;
  time: string | null;
}

export interface JudgmentAction {
  key: string;
  kind: JudgmentKind;
  /** 한 줄 요약(누가·어느 채널로·무엇을, S2-R2). 카드에만 쓰고 행동 기록에는 넣지 않는다. */
  summary: string;
  nameHint: string | null;
  /** 시각을 말한 원문 표현 그대로. 서버가 이것을 매장 시간대로 다시 계산해 date·time과 견준다(ST-M4-21). */
  whenText: string | null;
  /** 모델이 해석한 날짜 YYYY-MM-DD. */
  date: string | null;
  /** 모델이 해석한 시각 HH:mm. */
  time: string | null;
  durationMin: number | null;
  menuHint: string | null;
  /** 변경·취소에만. 등록·문의는 null. */
  target: JudgmentTarget | null;
  /** 요청에 붙은 대기 카드(c1…)·예정 예약(b1…)의 이름. 어느 것도 아니면 null. 실제 ID는 서버가 바꿔 끼운다. */
  refersTo: string | null;
  agreement: JudgmentAgreement;
}

export interface JudgmentResult {
  /** 지시문·규칙 판. 행동 기록 rule_version 칸과 같은 형식. */
  ruleVersion: string;
  /** 대화 전체가 끝났는지. 예약 할 일이 있으면 none일 수 없다. */
  threadState: ThreadState;
  actions: JudgmentAction[];
}

export interface JudgmentParseOptions {
  /** 요청에 붙인 대기 카드·예정 예약 이름(c1·b1…). 주면 refersTo가 이 안에 있어야 한다. 안 주면 이름 형식만 본다. */
  openItemKeys?: readonly string[];
}

export type JudgmentParse = { ok: true; value: JudgmentResult } | { ok: false; errors: string[] };

const ACTION_FIELDS = [
  'key', 'kind', 'summary', 'nameHint', 'whenText', 'date', 'time', 'durationMin', 'menuHint', 'target', 'refersTo', 'agreement',
] as const;
const TARGET_FIELDS = ['whenText', 'date', 'time'] as const;
const RULE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const KEY = /^[a-z0-9_-]{1,16}$/;
/** c = 대기 카드, b = 예정 예약(booking). 서버가 요청마다 1부터 붙인다. */
const OPEN_ITEM_KEY = /^[cb][1-9]\d?$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_ACTIONS = 10;
const MAX_TEXT = 200;
const MAX_DURATION_MIN = 24 * 60;

/** 모델 답(JSON.parse 결과)을 검사한다. 통과하면 타입이 붙은 값을, 아니면 `칸:규칙` 목록을 돌려준다. */
export function parseJudgmentResult(input: unknown, options: JudgmentParseOptions = {}): JudgmentParse {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ['$:type'] };
  unknownFields(input, ['ruleVersion', 'threadState', 'actions'], '', errors);
  if (typeof input.ruleVersion !== 'string' || !RULE_VERSION.test(input.ruleVersion)) errors.push('ruleVersion:format');
  if (!(THREAD_STATES as readonly unknown[]).includes(input.threadState)) errors.push('threadState:enum');
  else if (input.threadState === 'none' && Array.isArray(input.actions) && input.actions.length > 0) errors.push('threadState:none_with_actions');
  if (!Array.isArray(input.actions)) {
    errors.push('actions:type');
  } else if (input.actions.length > MAX_ACTIONS) {
    errors.push('actions:too_many');
  } else {
    const keys = new Set<unknown>();
    input.actions.forEach((item, i) => {
      const at = `actions[${i}]`;
      if (!isRecord(item)) { errors.push(`${at}:type`); return; }
      checkAction(item, at, options, errors);
      if (keys.has(item.key)) errors.push(`${at}.key:duplicate`);
      keys.add(item.key);
    });
  }
  return errors.length === 0 ? { ok: true, value: input as unknown as JudgmentResult } : { ok: false, errors };
}

function checkAction(item: Record<string, unknown>, at: string, options: JudgmentParseOptions, errors: string[]): void {
  unknownFields(item, ACTION_FIELDS, `${at}.`, errors);
  for (const field of ACTION_FIELDS) if (!(field in item)) errors.push(`${at}.${field}:required`);
  if ('agreement' in item && !(JUDGMENT_AGREEMENTS as readonly unknown[]).includes(item.agreement)) errors.push(`${at}.agreement:enum`);
  if ('refersTo' in item && item.refersTo !== null) {
    if (typeof item.refersTo !== 'string' || !OPEN_ITEM_KEY.test(item.refersTo)) errors.push(`${at}.refersTo:format`);
    // 목록 밖 이름은 모델이 지어낸 것이다. 형식 오류와 같이 판정 실패로 보고 다시 묻는다(설계 4-4절).
    else if (options.openItemKeys && !options.openItemKeys.includes(item.refersTo)) errors.push(`${at}.refersTo:unknown_item`);
  }
  if ('key' in item && (typeof item.key !== 'string' || !KEY.test(item.key))) errors.push(`${at}.key:format`);
  const kindKnown = (JUDGMENT_KINDS as readonly unknown[]).includes(item.kind);
  if ('kind' in item && !kindKnown) errors.push(`${at}.kind:enum`);
  if ('summary' in item) text(item.summary, false, `${at}.summary`, errors);
  for (const field of ['nameHint', 'whenText', 'menuHint'] as const) if (field in item) text(item[field], true, `${at}.${field}`, errors);
  if ('date' in item) date(item.date, `${at}.date`, errors);
  if ('time' in item) time(item.time, `${at}.time`, errors);
  if ('durationMin' in item && item.durationMin !== null) {
    const d = item.durationMin;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > MAX_DURATION_MIN) errors.push(`${at}.durationMin:range`);
  }
  if (!('target' in item) || !kindKnown) return;
  const changeOrCancel = item.kind === 'booking_change' || item.kind === 'booking_cancel';
  if (item.target === null) {
    if (changeOrCancel) errors.push(`${at}.target:required_for_change_or_cancel`);
    return;
  }
  if (!changeOrCancel) { errors.push(`${at}.target:only_for_change_or_cancel`); return; }
  if (!isRecord(item.target)) { errors.push(`${at}.target:type`); return; }
  const target = item.target;
  unknownFields(target, TARGET_FIELDS, `${at}.target.`, errors);
  for (const field of TARGET_FIELDS) if (!(field in target)) errors.push(`${at}.target.${field}:required`);
  if ('whenText' in target) text(target.whenText, true, `${at}.target.whenText`, errors);
  if ('date' in target) date(target.date, `${at}.target.date`, errors);
  if ('time' in target) time(target.time, `${at}.target.time`, errors);
}

function unknownFields(value: Record<string, unknown>, allowed: readonly string[], prefix: string, errors: string[]): void {
  for (const field of Object.keys(value)) {
    // 모델이 지어낸 칸 이름에 손님 글이 섞일 수 있어, 이름은 문자 종류와 상관없이 늘 `?`로 적는다.
    if (!allowed.includes(field)) errors.push(`${prefix}?:unknown_field`);
  }
}

function text(value: unknown, nullable: boolean, at: string, errors: string[]): void {
  if (value === null && nullable) return;
  if (typeof value !== 'string') errors.push(`${at}:type`);
  else if (value.trim() === '') errors.push(`${at}:empty`);
  else if (value.length > MAX_TEXT) errors.push(`${at}:too_long`);
}

function date(value: unknown, at: string, errors: string[]): void {
  if (value === null) return;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) { errors.push(`${at}:format`); return; }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) errors.push(`${at}:format`);
}

function time(value: unknown, at: string, errors: string[]): void {
  if (value !== null && (typeof value !== 'string' || !TIME.test(value))) errors.push(`${at}:format`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const nullableString = { type: ['string', 'null'] } as const;
const targetSchema = {
  type: ['object', 'null'],
  properties: { whenText: nullableString, date: nullableString, time: nullableString },
  required: [...TARGET_FIELDS],
  additionalProperties: false,
} as const;

/**
 * 모델 구조화 출력에 주는 JSON 스키마. 모델마다 지원하는 키워드가 달라 모양(칸·타입·종류)만 담고,
 * 날짜·시각 형식, 키 중복, 변경·취소의 target 같은 규칙은 parseJudgmentResult가 검사한다.
 */
export const JUDGMENT_RESULT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    ruleVersion: { type: 'string' },
    threadState: { type: 'string', enum: [...THREAD_STATES] },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          kind: { type: 'string', enum: [...JUDGMENT_KINDS] },
          summary: { type: 'string' },
          nameHint: nullableString,
          whenText: nullableString,
          date: nullableString,
          time: nullableString,
          durationMin: { type: ['integer', 'null'] },
          menuHint: nullableString,
          target: targetSchema,
          refersTo: nullableString,
          agreement: { type: 'string', enum: [...JUDGMENT_AGREEMENTS] },
        },
        required: [...ACTION_FIELDS],
        additionalProperties: false,
      },
    },
  },
  required: ['ruleVersion', 'threadState', 'actions'],
  additionalProperties: false,
} as const;
