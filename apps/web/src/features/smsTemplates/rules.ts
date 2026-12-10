// 문자 양식 규칙(설계 D-T8, 서버 설계 T2·T3). 화면은 이 모양만 안다.
// 진짜 규칙은 주드 문자 엔진의 공유 패키지 @bv/sms(#114) — 서버 저장 검사(#118)와 같은 함수라 규칙이 한 곳에 있다.
// 화면 검사는 친절하게 미리 알려 주는 것이고, 최종 판단은 서버가 저장할 때 한다.
import { ALLOWED, renderSmsTemplate, validateSmsTemplate, VARIABLE_KEYS, type TemplateError } from '@bv/sms';
import { TEMPLATE_VARIABLES, type SmsTemplateKey, type TemplateVariable } from './model';

export interface TemplatePreview {
  /** 샘플 값으로 채운 문자. 본문에 문제가 있으면 변수만 바꾼 글자(그래도 어떻게 보일지는 보여 준다). */
  text: string;
  /** 샘플 값으로 채운 문자의 바이트(EUC-KR). 본문에 문제가 있으면 undefined. */
  byteLength?: number;
  messageType?: 'SMS' | 'LMS';
  /** 저장할 수 없는 이유와 위치(글자 index, textarea 선택 범위와 같은 기준). */
  error?: { message: string; index?: number };
}

export interface TemplateRules {
  /** 그 종류에 쓸 수 있는 변수. null = 모름(칩을 모두 켜 둔다). */
  allowed(key: SmsTemplateKey): readonly TemplateVariable[] | null;
  preview(key: SmsTemplateKey, body: string): TemplatePreview;
}

/** 미리보기 샘플 값(합성 — 실제 고객 아님, 디자인 시안 예시). 날짜는 매장 시간대(기본 서울)로 렌더된다. */
const SAMPLE = {
  customerName: '이서연',
  shopName: '뷰티풀 에스테틱',
  appointmentStart: new Date('2026-12-02T06:00:00Z'),
  timezone: 'Asia/Seoul',
  menuName: '윤곽관리',
  shopLocation: '합성시 가상구 1층',
  deductedAmount: 50000,
  walletBalance: 320000,
  deductedSessions: 1,
  remainingSessions: 5,
  passName: '윤곽관리 10회권',
  // 모든 문자 끝 꼬리말 "문의 …"에 들어간다(M7-R1). 실제 번호는 매장 정보 칸 값.
  ownerContactPhone: '01000000000',
};

/** @bv/sms 오류 → 원장이 읽는 문장. 위치는 사람 기준(1부터)으로 보여 준다. */
export function templateErrorMessage(error: Pick<TemplateError, 'code'> & { index?: number; variable?: string; byteLength?: number }): string {
  const at = error.index === undefined ? '' : ` (${error.index + 1}번째 글자)`;
  switch (error.code) {
    case 'EMPTY_BODY': return '본문을 적어 주세요.';
    case 'INVALID_BRACES': return `중괄호 짝이 맞지 않아요${at}. 글자 { }를 쓰려면 {{ }}로 적어 주세요.`;
    case 'UNSUPPORTED_CHAR': return `문자로 보낼 수 없는 글자가 있어요${at}. 이모지·특수 기호를 빼 주세요.`;
    case 'UNKNOWN_VARIABLE': return `{${error.variable}}는 없는 변수예요${at}. 아래 칩에서 골라 주세요.`;
    case 'DISALLOWED_VARIABLE': return `{${error.variable}}는 이 양식에 쓸 수 없어요${at}.`;
    case 'BODY_TOO_LONG': return `2,000바이트를 넘었어요${error.byteLength ? ` (지금 ${error.byteLength.toLocaleString('ko-KR')}바이트)` : ''}.`;
    default: return '저장할 수 없는 본문이에요.';
  }
}

/** 본문에 문제가 있을 때도 모양은 보이게: 변수만 샘플로, `{{ }}`는 글자 하나로, 모르는 변수는 그대로. */
function looseText(body: string): string {
  return body.replace(/\{\{|\}\}|\{([^{}]+)\}/g, (m, name: string | undefined) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    return name !== undefined && Object.hasOwn(VARIABLE_KEYS, name) ? sampleText(name as TemplateVariable) : m;
  });
}

function sampleText(name: TemplateVariable): string {
  const one = renderSmsTemplate('pre_visit', `{${name}}`, SAMPLE);
  if (one.ok) return one.value.body;
  // pre_visit에 없는 변수(차감 금액·횟수)는 그 변수가 있는 칸으로 렌더한다.
  for (const slot of ['post_amount', 'post_session'] as const) {
    const r = renderSmsTemplate(slot, `{${name}}`, SAMPLE);
    if (r.ok) return r.value.body;
  }
  return `{${name}}`;
}

export const smsRules: TemplateRules = {
  allowed: (key) => TEMPLATE_VARIABLES.filter((name) => ALLOWED[key].includes(VARIABLE_KEYS[name])),
  preview: (key, body) => {
    const checked = validateSmsTemplate(key, body);
    if (!checked.ok) return { text: looseText(body), error: { message: templateErrorMessage(checked.error), index: indexOf(checked.error) } };
    const rendered = renderSmsTemplate(key, body, SAMPLE);
    if (!rendered.ok) return { text: looseText(body), error: { message: templateErrorMessage(rendered.error), index: indexOf(rendered.error) } };
    return { text: rendered.value.body, byteLength: rendered.value.byteLength, messageType: rendered.value.messageType };
  },
};

function indexOf(error: TemplateError): number | undefined {
  return 'index' in error ? error.index : undefined;
}
