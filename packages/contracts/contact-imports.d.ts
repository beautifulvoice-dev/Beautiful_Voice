// 폰 연락처 가져오기 API 타입(contact-imports.openapi.yaml, A2). 매장은 로그인 세션으로 정한다(ADR-0009).
import type { JsonSuccess } from './index';

export interface PhoneContact {
  /** 폰에 저장된 이름 그대로. 서버가 다듬는다. */
  name: string;
  /** 폰에 저장된 번호 그대로. 없으면 null 또는 ''. */
  phone: string | null;
}

export interface ContactImportRequest {
  /** 원장이 고른 연락처만. 1~2,000명. */
  contacts: PhoneContact[];
}

export type ContactImportRowStatus = 'created' | 'skipped' | 'error';

export type ContactImportIssueCode =
  | 'NAME_REQUIRED'
  | 'PHONE_INVALID'
  | 'PHONE_EXISTS'
  /** 같은 요청의 앞 줄과 같은 번호. relatedIndex = 앞 줄. */
  | 'PHONE_REPEATED'
  /** ASSUMPTION(Q-013): 번호 없는 연락처는 건너뜀. */
  | 'PHONE_MISSING'
  /** 경고: 유선번호라 문자를 받을 수 없음(고객은 만듦). */
  | 'LANDLINE';

export interface ContactImportIssue {
  code: ContactImportIssueCode;
  relatedIndex: number | null;
}

export interface ContactImportRow {
  /** 요청 contacts 안의 위치(0부터). */
  index: number;
  status: ContactImportRowStatus;
  issue: ContactImportIssue | null;
}

export interface ContactImportTotals {
  contacts: number;
  created: number;
  skipped: number;
  errors: number;
}

export interface ContactImport {
  totals: ContactImportTotals;
  rows: ContactImportRow[];
}

export type ContactImportResponse = JsonSuccess<{ contactImport: ContactImport }>;
