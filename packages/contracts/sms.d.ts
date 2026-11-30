// 문자 양식 API 타입(sms.openapi.yaml). 매장은 로그인 세션으로 정한다(ADR-0009).
import type { ErrorResponse } from './index';

export type SmsTemplateKey = 'pre_visit' | 'post_session' | 'post_amount' | 'post_general';

export interface SmsTemplate {
  id: string;
  key: SmsTemplateKey;
  body: string;
  /** 저장된 본문(변수 이름 글자 포함)을 EUC-KR로 센 바이트. */
  byteLength: number;
  messageType: 'SMS' | 'LMS';
  version: number;
  updatedAt: string;
}

export interface SmsTemplateListResponse {
  items: SmsTemplate[];
}

export interface SmsTemplatePatch {
  body: string;
  version: number;
}

/** @bv/sms validateSmsTemplate 오류 코드와 같다. */
export type SmsTemplateInvalidReason =
  | 'EMPTY_BODY'
  | 'INVALID_BRACES'
  | 'UNSUPPORTED_CHAR'
  | 'UNKNOWN_VARIABLE'
  | 'DISALLOWED_VARIABLE'
  | 'BODY_TOO_LONG';

export type SmsTemplateInvalidError = ErrorResponse<'TEMPLATE_INVALID'> & {
  details: {
    reason: SmsTemplateInvalidReason;
    /** UTF-16 위치. EMPTY_BODY에는 없다. */
    index?: number;
    variable?: string;
    byteLength?: number;
    maxBytes?: 2000;
  };
};

export type SmsTemplateConflictError = ErrorResponse<'VERSION_CONFLICT'> & {
  details: { current: SmsTemplate };
};
