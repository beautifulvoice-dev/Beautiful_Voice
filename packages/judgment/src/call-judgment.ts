// S10-2 통화 판정 — 통화 한 건을 B3 공통 판정 결과(@bv/contracts/judgment)로 받기 위한 요청 조립과 답 읽기.
// 모델은 "읽은 것"만 낸다. 손님 찾기(발신 번호), 날짜 재계산, 겹침, 카드 종류는 서버가 정한다(M4-R1).
// 모델에는 전화번호·매장 ID·고객 ID를 보내지 않는다(ST-M4-10). 녹음 안에 들리는 번호만 예외(D-59)다.
// 지금은 글(대본) 입력만 받는다. 녹음 입력은 파일 형식·모델이 정해진 뒤 같은 지시문에 붙인다(ST-M4-9).
import { JUDGMENT_RESULT_JSON_SCHEMA, parseJudgmentResult, type JudgmentParse, type JudgmentParseOptions } from '@bv/contracts/judgment';

/** 지시문 판. 지시문을 바꾸면 올린다. 행동 기록 rule_version에 그대로 남는다. */
export const CALL_RULE_VERSION = 'call-2026-12-18';

export interface CallTranscriptInput {
  /** 통화 시작 시각. "오늘·내일"의 기준이다(B3 D3: 연락이 생긴 시각). */
  startedAt: Date;
  /** 매장 시간대(IANA). 기본은 Asia/Seoul이지만 호출부가 매장 설정에서 넘긴다. */
  timeZone: string;
  /** 화자를 붙인 대본 줄. 예: "원장: 네 합성 뷰티입니다." */
  transcript: readonly string[];
}

export interface JudgmentRequest {
  ruleVersion: string;
  system: string;
  user: string;
  jsonSchema: typeof JUDGMENT_RESULT_JSON_SCHEMA;
}

const SYSTEM = `너는 1인 에스테틱 매장의 통화를 읽고 예약에 관한 할 일만 뽑는다. 답은 주어진 JSON 스키마 하나뿐이다.

종류(kind)
- booking_create: 새 예약의 날짜와 시각이 통화 끝까지 합의됐다.
- booking_change: 이미 있는 예약을 다른 날짜·시각으로 옮기기로 했다. target에 원래 예약 단서, date·time에 새 시각.
- booking_cancel: 이미 있는 예약을 취소했다. target에 취소할 예약 단서, date·time은 null.
- inquiry: 시간을 묻거나 조율하는 중, "다시 연락드릴게요"처럼 합의가 안 됨, 날짜나 시각 없이 예약하고 싶다고만 함, 통화가 끊김, 시술·가격을 물음.

규칙
- 말을 바꾸면 마지막에 합의한 것만 낸다.
- 예약과 상관없는 것이 분명할 때(택배, 광고, 잘못 건 전화, 사적인 대화)만 actions를 빈 배열로 낸다. 애매하면 inquiry로 낸다.
- 한 통화에 예약이 둘이면 항목을 둘 낸다. key는 a1, a2처럼 짓는다.
- 들리지 않았거나 말하지 않은 값은 지어내지 말고 null로 낸다. 칸을 빼지 않는다.
- whenText는 시각을 말한 원문 표현 그대로, date(YYYY-MM-DD)·time(HH:mm, 24시)은 통화 시작 시각 기준으로 해석한 값이다.
- nameHint는 손님이 밝힌 이름만, menuHint는 말한 시술 이름 그대로, durationMin은 길이를 말했을 때만.
- 알레르기 같은 손님 정보, 전화번호는 어느 칸에도 적지 않는다.
- summary는 원장이 볼 한 줄 요약이다(예: "통화로 내일 14:00 윤곽 예약").
- ruleVersion은 받은 값을 그대로 적는다.

합의(agreement, 항목마다)
- requested: 손님이 원한다고 말했고 원장 답은 아직 없다.
- proposed: 원장이 시각을 제안했고 손님 답을 기다린다.
- agreed: 손님과 원장이 같은 날짜·시각에 합의했다.
- declined: 손님이나 원장이 거절했거나 없던 일로 했다.

대화 상태(threadState, 답 전체에 하나)
- open: 답을 기다리는 중이라 이야기가 이어진다.
- closed: 합의나 거절로 이야기가 끝났다.
- none: 예약과 무관한 통화다. 이때 actions는 빈 배열이다.

refersTo는 늘 null로 낸다(통화에는 대기 카드·예약 목록을 붙이지 않는다).`;

const WEEKDAYS: Record<string, string> = { Sun: '일', Mon: '월', Tue: '화', Wed: '수', Thu: '목', Fri: '금', Sat: '토' };

/** 매장 현지 기준 "2026-12-09(수) 14:20". 모델이 "오늘·내일·이번 주"를 풀 기준이다. */
export function localAnchor(at: Date, timeZone: string): string {
  if (Number.isNaN(at.getTime())) throw new RangeError('startedAt must be a valid date');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}(${WEEKDAYS[parts.weekday]}) ${parts.hour}:${parts.minute}`;
}

/** 한국 휴대폰·050·유선 번호 모양을 [연락처]로 바꾼다. 날짜(12/19)·시각(14:00)·금액은 건드리지 않는다. 모델에 가는 글은 모두 이것을 거친다. */
export function maskPhones(text: string): string {
  return text.replace(/(?<!\d)(?:\+82[\s-]?)?0(?:1[016789]|50\d|[2-6]\d?|70)[\s.-]?\d{3,4}[\s.-]?\d{4}(?!\d)/g, '[연락처]');
}

export function buildCallJudgmentRequest(input: CallTranscriptInput): JudgmentRequest {
  // 대본에 말한 번호도 모델에 보내지 않는다(설계 8절, 글 판정과 같음).
  const lines = input.transcript.map((line) => maskPhones(line.trim())).filter((line) => line !== '');
  if (lines.length === 0) throw new RangeError('transcript must not be empty');
  const user = [
    `통화 시작: ${localAnchor(input.startedAt, input.timeZone)} (${input.timeZone})`,
    `ruleVersion: ${CALL_RULE_VERSION}`,
    '대본:',
    ...lines,
  ].join('\n');
  return { ruleVersion: CALL_RULE_VERSION, system: SYSTEM, user, jsonSchema: JUDGMENT_RESULT_JSON_SCHEMA };
}

/**
 * 모델 답 글을 읽는다. JSON이 아니거나 B3 형식이 아니거나 판이 다르면 판정 실패다(1·5·15분 재시도, M3-R5).
 * 오류는 `칸:규칙` 코드만 담아 로그에 남겨도 손님 글이 새지 않는다.
 */
export function readJudgmentAnswer(
  text: string,
  ruleVersion: string = CALL_RULE_VERSION,
  // 통화 요청에는 아직 대기 카드·예정 예약 목록을 붙이지 않으므로 refersTo는 null만 통과한다.
  options: JudgmentParseOptions = { openItemKeys: [] },
): JudgmentParse {
  const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, errors: ['$:json'] };
  }
  const parsed = parseJudgmentResult(json, options);
  if (parsed.ok && parsed.value.ruleVersion !== ruleVersion) return { ok: false, errors: ['ruleVersion:mismatch'] };
  return parsed;
}
