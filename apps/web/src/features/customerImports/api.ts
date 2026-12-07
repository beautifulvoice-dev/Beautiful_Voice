// S7 고객 장부 가져오기 창구(imports.openapi.yaml, BEA-230 ④). 화면은 이 인터페이스만 안다.
// 실제 API: POST /api/customer-imports/preview, POST /api/customer-imports(+Idempotency-Key) — 매장은 세션(ADR-0009).
import type { ImportJob, ImportReport, ImportRow } from '@bv/contracts';
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { HttpError, http, resourceOf, sessionPath, type Http } from '@/lib/http';

export interface ImportFile {
  fileName: string;
  content: string;
}

export interface CustomerImportApi {
  /** 저장하지 않는다. */
  preview(file: ImportFile): Promise<ImportReport>;
  /** 같은 내용 재시도는 같은 키(응답을 못 받았을 때 두 번 들어가지 않게). */
  run(file: ImportFile, idempotencyKey: string): Promise<ImportJob>;
}

// 공통 응답 data를 풀어 지금 모양으로 돌려준다. 서버가 옛 JSON으로 답해도 같은 값이고, 모양이 다르면 연결 실패로 본다(lib/http).
const reportData = resourceOf('report');
const customerImportData = resourceOf('customerImport');

export function createHttpCustomerImportApi(client: Http): CustomerImportApi {
  return {
    preview: (file) => client.send<ImportReport>('POST', sessionPath('customer-imports', 'preview'), { envelope: reportData, body: file }),
    run: (file, idempotencyKey) =>
      client.send<ImportJob>('POST', sessionPath('customer-imports'), { envelope: customerImportData, body: file, idempotencyKey }),
  };
}

/**
 * 서버 없이 화면을 볼 때(가짜 모드)만 쓰는 단순 흉내. 진짜 규칙(같은 번호 묶기·엣지)은 서버 엔진(@bv/customers/import)이 한다.
 * 이름 칸이 빈 줄은 오류, 나머지는 신규로 센다. 같은 글자 파일을 다시 가져오면 처음 결과를 돌려준다.
 */
export function createMemoryCustomerImportApi(): CustomerImportApi {
  const done = new Map<string, ImportJob>();
  const plan = (content: string): ImportReport => {
    const [header = '', ...lines] = content.replace(/^﻿/u, '').split(/\r\n|\r|\n/u);
    const columns = header.split(',').map((c) => c.trim());
    if (!columns.includes('이름')) throw new HttpError(422, 'CSV_INVALID', { reason: 'NAME_COLUMN_MISSING' });
    const nameAt = columns.indexOf('이름');
    const rows: ImportRow[] = lines.flatMap((text, i) => {
      if (text.trim() === '') return [];
      const name = text.split(',')[nameAt]?.trim() || null;
      return [name
        ? { line: i + 2, status: 'created' as const, name, issues: [] }
        : { line: i + 2, status: 'error' as const, name: null, issues: [{ code: 'NAME_REQUIRED' as const, severity: 'error' as const, column: '이름' as const }] }];
    });
    const created = rows.filter((r) => r.status === 'created').length;
    return {
      rows, ignoredColumns: columns.filter((c) => c !== '' && !KNOWN_COLUMNS.includes(c)),
      totals: { rows: rows.length, customersCreated: created, rowsMerged: 0, rowsSkippedExisting: 0, rowsWithErrors: rows.length - created, rowsWithWarnings: 0, passesCreated: 0, openingBalances: 0 },
    };
  };
  return {
    preview: async ({ content }) => plan(content),
    async run({ fileName, content }) {
      const before = done.get(content);
      if (before) return { ...before, alreadyImported: true, rows: before.rows.map((r) => ({ ...r, name: null })) };
      const job: ImportJob = { ...plan(content), id: crypto.randomUUID(), fileName, createdAt: new Date().toISOString(), alreadyImported: false };
      done.set(content, job);
      return job;
    },
  };
}

const KNOWN_COLUMNS = ['이름', '전화번호', '선불잔액', '횟수권명', '잔여횟수', '기록사항', '생년월일', '거주동네'];

/** undefined = 주입 안 함(테스트가 아니면 가짜/실제 고르기). */
const CustomerImportApiContext = createContext<CustomerImportApi | undefined>(undefined);
export const CustomerImportApiProvider = CustomerImportApiContext.Provider;

let fakeApi: CustomerImportApi | null = null;
/** 주입한 것(테스트) → 가짜 모드면 메모리 → 아니면 실제 API. 배포 빌드에는 가짜가 없다(apiMode). */
export function useCustomerImportApi(): CustomerImportApi {
  const injected = useContext(CustomerImportApiContext);
  return useMemo(() => {
    if (injected) return injected;
    if (FAKE_API) return (fakeApi ??= createMemoryCustomerImportApi());
    return createHttpCustomerImportApi(http);
  }, [injected]);
}
