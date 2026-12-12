// 종이 장부 판독 화면의 순수 함수: 사진 검사, 횟수 읽는 법, 판독 표 → 고객 장부 CSV(같은 가져오기 길로 넣는다, DEC-035).
import type { LedgerRow, TallyRule } from '@bv/contracts';

export const MAX_PHOTOS = 20;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

export const TALLY_OPTIONS: readonly { value: TallyRule; label: string; example: string }[] = [
  { value: 'strokes_used', label: '正자 획수 = 쓴 횟수', example: '한 획이 1회, 正 하나가 5회' },
  { value: 'paren_remaining', label: '괄호 숫자 = 남은 횟수', example: '10(3)이면 3회 남음' },
  { value: 'paren_used', label: '괄호 숫자 = 쓴 횟수', example: '10(3)이면 3회 씀, 7회 남음' },
  { value: 'strike_last_remaining', label: '취소선 끝 숫자 = 남은 횟수', example: '10→9→8에서 10·9에 줄이 있으면 8회 남음' },
];

/** 올리기 전에 막는다(서버도 같은 규칙으로 422). 문제가 없으면 null. */
export function photoProblem(files: readonly File[]): string | null {
  if (files.length > MAX_PHOTOS) return `사진은 한 번에 ${MAX_PHOTOS}장까지 올릴 수 있어요.`;
  if (files.some((f) => f.type !== 'image/jpeg' && f.type !== 'image/png')) return 'jpg·png 사진만 올릴 수 있어요.';
  if (files.some((f) => f.size > MAX_PHOTO_BYTES)) return '한 장에 10MB까지 올릴 수 있어요.';
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES) return '사진은 합쳐 60MB까지 올릴 수 있어요.';
  return null;
}

export const failedText = (count: number) => `${count}장을 읽지 못했어요 · 다시 찍어 올려 주세요`;

/** 표에서 고치는 줄. 숫자 칸도 원장이 적는 그대로 글자로 둔다(가져오기 엔진이 검사한다). */
export interface EditableRow {
  include: boolean;
  photoIndex: number;
  box: LedgerRow['box'];
  unsure: LedgerRow['unsure'];
  name: string;
  phone: string;
  prepaidBalance: string;
  passName: string;
  passRemaining: string;
  memo: string;
}

export const COLUMNS = [
  ['name', '이름'], ['phone', '전화번호'], ['prepaidBalance', '선불잔액'], ['passName', '횟수권명'], ['passRemaining', '잔여횟수'], ['memo', '기록사항'],
] as const;

export function toEditable(row: LedgerRow): EditableRow {
  const s = (v: string | number | null) => (v === null ? '' : String(v));
  return {
    include: true, photoIndex: row.photoIndex, box: row.box, unsure: row.unsure,
    name: s(row.name), phone: s(row.phone), prepaidBalance: s(row.prepaidBalance), passName: s(row.passName), passRemaining: s(row.passRemaining), memo: s(row.memo),
  };
}

// 칸 안 줄바꿈은 공백으로 — 가져오기의 줄 번호(물리 줄)가 표 순서와 어긋나지 않게(#290 해나 리뷰).
const cell = (v: string) => {
  const flat = v.replace(/\s*[\r\n]+\s*/gu, ' ').trim();
  return /[",]/u.test(flat) ? `"${flat.replace(/"/gu, '""')}"` : flat;
};

/** 실제로 CSV에 들어가는 줄: 넣기로 둔 줄 중 칸이 다 빈 줄은 뺀다(가져오기가 행으로 세지 않음). 결과의 줄 번호 = 머리글 1 + 이 목록 순서. */
export function importRows<T extends EditableRow>(rows: readonly T[]): T[] {
  return rows.filter((r) => r.include && COLUMNS.some(([key]) => cell(r[key]) !== ''));
}

/** 넣기로 둔 줄 → 고객 장부 CSV(머리글은 가져오기 양식의 칸 이름). */
export function toImportCsv(rows: readonly EditableRow[]): string {
  const lines = importRows(rows).map((r) => COLUMNS.map(([key]) => cell(r[key])).join(','));
  return [COLUMNS.map(([, label]) => label).join(','), ...lines].join('\r\n') + '\r\n';
}
