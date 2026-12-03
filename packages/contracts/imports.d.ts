// 고객 장부 가져오기(CSV) API 타입(imports.openapi.yaml). 매장은 로그인 세션으로 정한다(ADR-0009).
import type { ErrorResponse } from './index';

export interface ImportFile {
  fileName: string;
  /** 브라우저가 인코딩(UTF-8, 아니면 EUC-KR)을 맞춰 읽은 CSV 글자. */
  content: string;
}

export type ImportColumn = '이름' | '전화번호' | '선불잔액' | '횟수권명' | '잔여횟수' | '기록사항' | '생년월일' | '거주동네';

export type ImportRowStatus = 'created' | 'merged' | 'skipped_existing' | 'error';

export type ImportIssueCode =
  | 'NAME_REQUIRED'
  | 'PHONE_INVALID'
  | 'BIRTHDATE_INVALID'
  | 'BALANCE_INVALID'
  | 'SESSIONS_INVALID'
  | 'PASS_NAME_REQUIRED'
  /** 머리글보다 칸이 많음(칸이 밀림). */
  | 'TOO_MANY_CELLS'
  /** 닫는 따옴표 뒤에 글자가 붙은 칸("30000"0). column = 그 칸. */
  | 'QUOTE_INVALID'
  | 'MERGE_CONFLICT'
  | 'DUPLICATE_PASS'
  /** 같은 번호의 다른 행에 오류가 있어 이 행도 가져오지 않음(relatedLines = 오류 행). */
  | 'RELATED_ROW_ERROR'
  | 'PHONE_EXISTS'
  /** 경고: 번호 칸이 빔 — 등록은 되지만 문자를 받을 수 없음(AC-MS-28). */
  | 'PHONE_MISSING'
  | 'SAME_PERSON_SUSPECTED'
  | 'EXISTING_SIMILAR'
  | 'LANDLINE';

export interface ImportIssue {
  code: ImportIssueCode;
  severity: 'error' | 'skip' | 'warning';
  column?: ImportColumn;
  relatedLines?: number[];
}

export interface ImportRow {
  /** 파일의 줄 번호(머리글이 1). */
  line: number;
  status: ImportRowStatus;
  /** 화면 표시용. 이미 가져온 결과(alreadyImported)에서는 null. */
  name: string | null;
  issues: ImportIssue[];
}

export interface ImportTotals {
  rows: number;
  customersCreated: number;
  rowsMerged: number;
  rowsSkippedExisting: number;
  rowsWithErrors: number;
  rowsWithWarnings: number;
  passesCreated: number;
  openingBalances: number;
}

export interface ImportReport {
  totals: ImportTotals;
  rows: ImportRow[];
  ignoredColumns: string[];
}

export interface ImportJob extends ImportReport {
  id: string;
  fileName: string;
  createdAt: string;
  alreadyImported: boolean;
}

export type CsvInvalidReason = 'EMPTY_FILE' | 'NAME_COLUMN_MISSING' | 'DUPLICATE_COLUMN' | 'UNCLOSED_QUOTE' | 'HEADER_QUOTE_INVALID' | 'TOO_MANY_ROWS';

export type CsvInvalidError = ErrorResponse<'CSV_INVALID'> & {
  details: { reason: CsvInvalidReason; line?: number; column?: string; maxRows?: 2000 };
};
