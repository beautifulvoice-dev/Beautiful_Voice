// S7 가져오기 화면의 글자·파일 처리(순수 함수). 이유 코드 → 원장이 읽는 문장, 파일 → 글자(인코딩), 양식 파일.
import type { ImportIssue, ImportRow, ImportRowStatus } from '@bv/contracts';

/** ASSUMPTION(설계 D6): 서버와 같은 1MB. 넘으면 올리기 전에 막는다. */
export const MAX_FILE_BYTES = 1_048_576;

export const STATUS_TEXT: Record<ImportRowStatus, string> = {
  created: '신규', merged: '묶음', skipped_existing: '건너뜀', error: '오류',
};

// 계약에 나중에 더해진 코드(RELATED_ROW_ERROR·TOO_MANY_CELLS, #146)도 읽을 수 있게 글자 키로 둔다. 모르는 코드는 코드 그대로.
const ISSUE_TEXT: Record<string, string> = {
  NAME_REQUIRED: '이름이 비어 있어요',
  PHONE_INVALID: '전화번호 형식이 아니에요',
  BIRTHDATE_INVALID: '생년월일은 1990-03-05처럼 적어 주세요',
  BALANCE_INVALID: '선불잔액은 숫자로 적어 주세요(예: 30,000)',
  SESSIONS_INVALID: '잔여횟수를 숫자로 적어 주세요(예: 3)',
  PASS_NAME_REQUIRED: '잔여횟수가 있으면 횟수권명도 적어 주세요',
  QUOTE_INVALID: '따옴표(") 뒤에 글자가 더 붙어 있어요 — 칸 내용을 다시 확인해 주세요',
  TOO_MANY_CELLS: '칸이 머리글보다 많아요 — 쉼표가 든 금액은 따옴표로 감싸 주세요',
  MERGE_CONFLICT: '같은 번호 줄끼리 내용이 달라요',
  DUPLICATE_PASS: '같은 번호에 같은 횟수권이 두 번 있어요',
  RELATED_ROW_ERROR: '같은 번호의 다른 줄에 오류가 있어 함께 빼요',
  PHONE_EXISTS: '이미 등록된 번호라 건너뛰어요',
  PHONE_MISSING: '번호가 없어 문자를 받을 수 없어요',
  SAME_PERSON_SUSPECTED: '이어진 줄과 같은 사람일 수 있어요(따로 등록돼요)',
  EXISTING_SIMILAR: '이름·잔액이 같은 고객이 이미 있어요',
  LANDLINE: '유선번호라 문자를 받을 수 없어요',
};

export function issueText(issue: ImportIssue): string {
  const base = ISSUE_TEXT[issue.code] ?? issue.code;
  const column = issue.code === 'MERGE_CONFLICT' && issue.column ? ` (${issue.column})` : '';
  const related = issue.relatedLines?.length ? ` · ${issue.relatedLines.join(', ')}줄` : '';
  return `${base}${column}${related}`;
}

/** 표에 보일 줄: 오류·건너뜀·경고가 있는 줄만(문제 없는 줄은 건수로만, 해나 12/02). */
export function problemRows(rows: readonly ImportRow[]): ImportRow[] {
  return rows.filter((r) => r.status === 'error' || r.status === 'skipped_existing' || r.issues.length > 0);
}

const CSV_INVALID_TEXT: Record<string, string> = {
  EMPTY_FILE: '파일이 비어 있어요.',
  NAME_COLUMN_MISSING: "첫 줄(머리글)에 '이름' 칸이 없어요. 양식을 내려받아 머리글을 맞춰 주세요.",
  DUPLICATE_COLUMN: '머리글에 같은 칸이 두 번 있어요.',
  UNCLOSED_QUOTE: '따옴표(")가 닫히지 않은 줄이 있어요.',
  HEADER_QUOTE_INVALID: '머리글에서 닫는 따옴표 뒤에 글자가 붙어 있어요. 머리글을 확인해 주세요.',
  TOO_MANY_ROWS: '한 번에 2,000줄까지 가져올 수 있어요. 파일을 나눠 주세요.',
};

export function csvInvalidText(details: Record<string, unknown>): string {
  const base = CSV_INVALID_TEXT[String(details.reason)] ?? 'CSV 파일을 읽을 수 없어요.';
  const where = typeof details.line === 'number' ? ` (${details.line}줄)` : typeof details.column === 'string' ? ` (${details.column})` : '';
  return `${base}${where}`;
}

/**
 * 고른 파일 → 글자. UTF-8로 먼저 읽고, 깨지면 EUC-KR(한국어 엑셀이 "CSV"로 저장하면 흔함)로 읽는다(설계 §4).
 * 엑셀 파일·1MB 초과는 올리기 전에 막는다.
 */
export async function readCsvFile(file: File): Promise<{ ok: true; content: string } | { ok: false; message: string }> {
  if (/\.xlsx?$/iu.test(file.name)) return { ok: false, message: "엑셀 파일은 '다른 이름으로 저장 → CSV'로 저장해 올려 주세요." };
  if (file.size > MAX_FILE_BYTES) return { ok: false, message: '파일이 너무 커요. 1MB까지 올릴 수 있어요.' };
  const bytes = await file.arrayBuffer();
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    content = new TextDecoder('euc-kr').decode(bytes);
  }
  // 0바이트·BOM만·빈 줄만이면 올리지 않는다(QA-07). UTF-8 디코더가 BOM을 떼지만 EUC-KR로 읽힌 경우도 같이 막는다.
  if (content.replace(/^\uFEFF/u, '').trim() === '') return { ok: false, message: CSV_INVALID_TEXT.EMPTY_FILE! };
  if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) return { ok: false, message: '파일이 너무 커요. 1MB까지 올릴 수 있어요.' };
  return { ok: true, content };
}

/** 양식 파일(D9): 지원 칸 8개 머리글 + 합성 예시 2줄. 엑셀이 한글을 바로 읽게 BOM을 붙인다. */
export const TEMPLATE_CSV = '﻿' + [
  '이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항,생년월일,거주동네',
  '김하늘,010-0000-0001,"30,000",윤곽 10회권,3,민감성 피부,1990-03-05,합성동',
  '김하늘,010-0000-0001,"30,000",등관리 5회권,5,,1990-03-05,합성동',
].join('\r\n') + '\r\n';
