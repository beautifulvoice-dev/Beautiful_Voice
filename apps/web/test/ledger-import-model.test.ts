// 장부 사진 → 가져오기 CSV: 줄 번호가 표 순서와 맞아야 [오류 줄 고치기]가 오류 줄만 되돌린다(#290 해나 리뷰).
import { parseCsv } from '@bv/customers/import';
import { describe, expect, it } from 'vitest';
import { type EditableRow, importRows, toImportCsv } from '@/features/ledgerImport/model';

const row = (patch: Partial<EditableRow>): EditableRow => ({
  include: true, photoIndex: 0, box: null, unsure: [],
  name: '', phone: '', prepaidBalance: '', passName: '', passRemaining: '', memo: '', ...patch,
} as EditableRow);

describe('toImportCsv 줄 번호', () => {
  it('기록사항 줄바꿈과 다 빈 줄이 있어도 CSV 줄 번호 = 머리글 1 + importRows 순서', () => {
    const rows = [
      row({ name: '합성손님A', memo: '민감성\n피부' }),
      row({}),
      row({ name: '합성손님B', memo: '첫 줄\r\n둘째 줄, 쉼표' }),
      row({ name: '빼기', include: false }),
      row({ name: '합성손님C' }),
    ];
    const parsed = parseCsv(toImportCsv(rows));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const data = parsed.records.slice(1);
    const sent = importRows(rows);
    expect(sent.map((r) => r.name)).toEqual(['합성손님A', '합성손님B', '합성손님C']);
    expect(data.map((r) => r.line)).toEqual(sent.map((_, i) => i + 2));
    expect(data.map((r) => r.cells[5])).toEqual(['민감성 피부', '첫 줄 둘째 줄, 쉼표', '']);
  });
});
