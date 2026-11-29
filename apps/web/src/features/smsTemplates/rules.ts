import { ALLOWED, VARIABLE_KEYS, renderSmsTemplate, validateSmsTemplate, type SmsTemplateValues, type TemplateError } from '@bv/sms';
import { TEMPLATE_VARIABLES, type SmsTemplateKey, type TemplateVariable } from './model';

export interface TemplatePreview {
  /** 샘플 값으로 채운 문자. */
  text: string;
  byteLength?: number;
  messageType?: 'SMS' | 'LMS';
  invalidBody?: boolean;
  error?: string;
}

export interface TemplateRules {
  allowed(key: SmsTemplateKey): readonly TemplateVariable[];
  preview(key: SmsTemplateKey, body: string): TemplatePreview;
}

/** 미리보기 샘플 값(합성 — 실제 고객 아님, 디자인 시안 예시). */
const SAMPLE: SmsTemplateValues = {
  customerName: '이서연',
  shopName: '뷰티풀 에스테틱',
  appointmentStart: new Date('2026-12-02T06:00:00Z'),
  menuName: '윤곽관리',
  shopLocation: '합성시 가상구 1층',
  deductedAmount: 50_000,
  walletBalance: 320_000,
  deductedSessions: 1,
  remainingSessions: 5,
  passName: '윤곽관리 10회권',
};

function describeError(error: TemplateError): string {
  const position = 'index' in error ? `${error.index + 1}번째 위치에 ` : '';
  switch (error.code) {
    case 'EMPTY_BODY': return '본문을 적어 주세요.';
    case 'INVALID_BRACES': return `${position}변수 괄호를 확인해 주세요.`;
    case 'UNKNOWN_VARIABLE': return `${position}알 수 없는 변수 {${error.variable}}가 있어요.`;
    case 'DISALLOWED_VARIABLE': return `${position}이 양식에서 쓸 수 없는 변수 {${error.variable}}가 있어요.`;
    case 'UNSUPPORTED_CHAR': return `${position}문자로 보낼 수 없는 글자가 있어요.`;
    case 'BODY_TOO_LONG': return `본문이 ${error.byteLength.toLocaleString('ko-KR')}B예요. ${error.index + 1}번째 위치부터 2,000B를 넘어요.`;
    case 'MISSING_TITLE': return '긴 문자에 넣을 매장 이름이 필요해요.';
    case 'MISSING_VARIABLE':
    case 'INVALID_VARIABLE_VALUE': return `{${error.variable}}에 넣을 값을 확인해 주세요.`;
  }
}

export const smsTemplateRules: TemplateRules = {
  allowed: (key) => TEMPLATE_VARIABLES.filter((name) => ALLOWED[key].includes(VARIABLE_KEYS[name])),
  preview: (key, body) => {
    const validation = validateSmsTemplate(key, body);
    if (!validation.ok) {
      return {
        text: body, invalidBody: true, error: describeError(validation.error),
        byteLength: validation.error.code === 'BODY_TOO_LONG' ? validation.error.byteLength : undefined,
      };
    }
    const rendered = renderSmsTemplate(key, body, SAMPLE);
    if (!rendered.ok) return { text: body, error: `미리 보기 예시에서 ${describeError(rendered.error)}` };
    return { text: rendered.value.body, byteLength: rendered.value.byteLength, messageType: rendered.value.messageType };
  },
};
