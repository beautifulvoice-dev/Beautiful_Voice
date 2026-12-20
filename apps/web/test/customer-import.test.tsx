// S7 고객 장부 가져오기 화면(BEA-230 ④, 설계 2026-11-30 S7 §4·D7·D9). 실제 API는 httpApi 모양 — 여기서는 주입한 가짜. 합성 데이터만.
import type { ImportJob, ImportReport } from '@bv/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CustomerImportApiProvider, createHttpCustomerImportApi, type CustomerImportApi } from '@/features/customerImports/api';
import { readCsvFile, TEMPLATE_CSV } from '@/features/customerImports/model';
import { createHttp, HttpError, NetworkError, type Http } from '@/lib/http';
import { createMemorySettingsApi, SettingsApiProvider } from '@/features/settings/api';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

// jsdom에는 scrollIntoView가 없다 — 결과로 올리는지(UX-08)만 본다.
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

const report: ImportReport = {
  ignoredColumns: ['비고'],
  totals: { rows: 5, customersCreated: 2, rowsMerged: 1, rowsSkippedExisting: 1, rowsWithErrors: 1, rowsWithWarnings: 1, passesCreated: 2, openingBalances: 3 },
  rows: [
    { line: 2, status: 'created', name: '고객A', issues: [] },
    { line: 3, status: 'merged', name: '고객A', issues: [] },
    { line: 4, status: 'created', name: '고객B', issues: [{ code: 'PHONE_MISSING', severity: 'warning', column: '전화번호' }] },
    { line: 5, status: 'skipped_existing', name: '고객C', issues: [{ code: 'PHONE_EXISTS', severity: 'skip', column: '전화번호' }] },
    { line: 6, status: 'error', name: '고객D', issues: [{ code: 'MERGE_CONFLICT', severity: 'error', column: '선불잔액', relatedLines: [7] }] },
  ],
};
const job = (extra: Partial<ImportJob> = {}): ImportJob => ({
  ...report, id: '00000000-0000-4000-8000-000000000001', fileName: '합성 장부.csv', createdAt: '2026-12-02T06:20:00Z', alreadyImported: false, ...extra,
});

function fakeApi(overrides: Partial<CustomerImportApi> = {}) {
  return { preview: vi.fn(async () => report), run: vi.fn(async () => job()), ...overrides } satisfies CustomerImportApi;
}

function renderAt(api: CustomerImportApi, path = '/settings/customer-import') {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={createMemorySettingsApi()}>
        <CustomerImportApiProvider value={api}>
          <RouterProvider router={router} />
        </CustomerImportApiProvider>
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const csvFile = (text: string, name = '합성 장부.csv') => new File([text], name, { type: 'text/csv' });
const pick = async (file: File) => userEvent.upload(await screen.findByLabelText('CSV 파일'), file);

describe('고객 장부 가져오기 — 미리 보기 → 가져오기', () => {
  it('설정 목록에 항목이 있고 누르면 이 화면이 열린다', async () => {
    setTestWidth(375);
    const router = renderAt(fakeApi(), '/settings');
    // 웹 내비(CSS로 숨김)와 폰 목록에 같은 링크가 있다 — 폰 목록 쪽(뒤)을 누른다.
    const links = await screen.findAllByRole('link', { name: /고객 장부 가져오기 \(CSV\)/ });
    await userEvent.click(links.at(-1)!);
    expect(router.state.location.pathname).toBe('/settings/customer-import');
    expect(await screen.findByRole('heading', { level: 1, name: '고객 장부 가져오기 (CSV)' })).toBeInTheDocument();
  });

  it('파일을 고르면 미리 보기(저장 없음) — 건수와 문제 있는 줄만 표로, 확인하면 같은 파일로 가져온다', async () => {
    setTestWidth(1280);
    const run = vi.fn<CustomerImportApi['run']>(async () => job());
    const api = fakeApi({ run });
    renderAt(api);
    await pick(csvFile('이름,전화번호\n고객A,010-0000-0001'));
    const preview = await screen.findByRole('region', { name: '미리 보기' });
    expect(api.preview).toHaveBeenCalledWith({ fileName: '합성 장부.csv', content: '이름,전화번호\n고객A,010-0000-0001' });
    expect(run).not.toHaveBeenCalled();
    const totals = within(preview).getByLabelText('건수');
    expect(within(totals).getByText('신규 고객').nextSibling).toHaveTextContent('2');
    expect(within(totals).getByText('오류 줄').nextSibling).toHaveTextContent('1');
    expect(within(preview).getByText('읽지 않은 칸: 비고')).toBeInTheDocument();
    const table = within(preview).getByRole('table', { name: '확인할 줄' });
    // 문제 없는 2·3줄은 표에 없다
    expect(within(table).getAllByRole('row').slice(1).map((r) => r.querySelector('td')?.textContent)).toEqual(['4', '5', '6']);
    expect(within(table).getByText('같은 번호 줄끼리 내용이 달라요 (선불잔액) · 7줄')).toBeInTheDocument();

    await userEvent.click(within(preview).getByRole('button', { name: '2명 가져오기' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('오류 1줄은 빼고 가져와요');
    await userEvent.click(within(dialog).getByRole('button', { name: '가져오기' }));
    expect(run).toHaveBeenCalledTimes(1);
    const [file, key] = run.mock.calls[0]!;
    expect(file).toEqual({ fileName: '합성 장부.csv', content: '이름,전화번호\n고객A,010-0000-0001' });
    expect(key).toMatch(/.+/u);
    const done = await screen.findByRole('heading', { name: '가져왔어요' });
    // 긴 미리 보기 아래에서 확정해도 결과 제목으로 올라가 포커스가 간다(12/21 사용자 QA UX-08).
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(done);
    expect(done).toHaveFocus();
    expect(screen.getByRole('link', { name: '고객 목록 보기' })).toHaveAttribute('href', '/customers');
  });

  it('같은 파일을 이미 가져왔으면 그때 날짜와 결과를 보인다', async () => {
    const api = fakeApi({ run: vi.fn(async () => job({ alreadyImported: true, rows: report.rows.map((r) => ({ ...r, name: null })) })) });
    renderAt(api);
    await pick(csvFile('이름\n고객A'));
    await userEvent.click(await screen.findByRole('button', { name: '2명 가져오기' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '가져오기' }));
    expect(await screen.findByRole('heading', { name: /이미 가져온 파일이에요 \(12\. 2\. 오후 3:20\)/ })).toBeInTheDocument();
  });

  it('응답을 못 받으면 같은 키로 다시 보낸다(두 번 들어가지 않게)', async () => {
    const run = vi.fn<CustomerImportApi['run']>().mockRejectedValueOnce(new NetworkError()).mockResolvedValueOnce(job());
    renderAt(fakeApi({ run }));
    await pick(csvFile('이름\n고객A'));
    for (let i = 0; i < 2; i += 1) {
      await userEvent.click(await screen.findByRole('button', { name: '2명 가져오기' }));
      await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '가져오기' }));
    }
    expect(screen.getByRole('heading', { name: '가져왔어요' })).toBeInTheDocument();
    expect(run.mock.calls[0]![1]).toBe(run.mock.calls[1]![1]);
  });

  it('신규가 0명이면 가져오기 버튼이 꺼진다', async () => {
    renderAt(fakeApi({ preview: vi.fn(async () => ({ ...report, totals: { ...report.totals, customersCreated: 0 } })) }));
    await pick(csvFile('이름\n고객A'));
    expect(await screen.findByRole('button', { name: '0명 가져오기' })).toBeDisabled();
  });
});

describe('고객 장부 가져오기 — 파일 문제', () => {
  it('엑셀 파일은 올리지 않고 CSV로 저장하라고 안내', async () => {
    const api = fakeApi();
    renderAt(api);
    const input = await screen.findByLabelText('CSV 파일');
    await userEvent.upload(input, new File(['x'], '장부.xlsx'), { applyAccept: false });
    expect(await screen.findByRole('alert')).toHaveTextContent("'다른 이름으로 저장 → CSV'");
    expect(api.preview).not.toHaveBeenCalled();
  });

  it('서버가 CSV_INVALID·413이면 이유를 보인다', async () => {
    const preview = vi.fn<CustomerImportApi['preview']>()
      .mockRejectedValueOnce(new HttpError(422, 'CSV_INVALID', { reason: 'UNCLOSED_QUOTE', line: 3 }))
      .mockRejectedValueOnce(new HttpError(413, 'PAYLOAD_TOO_LARGE', {}));
    renderAt(fakeApi({ preview }));
    await pick(csvFile('이름\n"고객'));
    expect(await screen.findByRole('alert')).toHaveTextContent('따옴표(")가 닫히지 않은 줄이 있어요. (3줄)');
    await pick(csvFile('이름\n고객'));
    expect(await screen.findByRole('alert')).toHaveTextContent('1MB까지');
  });

  it('UTF-8이 아니면 EUC-KR로 읽는다(한국어 엑셀 CSV)', async () => {
    // "이름\n김하늘"의 EUC-KR 바이트(합성)
    const bytes = new Uint8Array([0xc0, 0xcc, 0xb8, 0xa7, 0x0a, 0xb1, 0xe8, 0xc7, 0xcf, 0xb4, 0xc3]);
    expect(await readCsvFile(new File([bytes], 'euc.csv'))).toEqual({ ok: true, content: '이름\n김하늘' });
    expect(await readCsvFile(new File(['﻿이름\n김하늘'], 'utf8.csv'))).toEqual({ ok: true, content: '이름\n김하늘' });
  });

  it('0바이트·BOM만·빈 줄만인 파일은 올리지 않고 비어 있다고 안내(QA-07)', async () => {
    for (const body of ['', '\uFEFF', '\r\n \r\n']) {
      expect(await readCsvFile(new File([body], 'empty.csv'))).toEqual({ ok: false, message: '파일이 비어 있어요.' });
    }
  });

  it('양식 파일은 지원 칸 8개 머리글 + 합성 예시, 엑셀용 BOM', () => {
    expect(TEMPLATE_CSV.startsWith('﻿이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항,생년월일,거주동네\r\n')).toBe(true);
    expect(TEMPLATE_CSV).toContain('010-0000-0001');
  });
});

describe('실제 API 창구', () => {
  it('미리 보기는 키 없이, 가져오기는 Idempotency-Key와 함께 세션 경로로 보낸다', async () => {
    const send = vi.fn(async () => report);
    const api = createHttpCustomerImportApi({ get: vi.fn(), send } as unknown as Http);
    const file = { fileName: 'a.csv', content: '이름\n고객' };
    await api.preview(file);
    await api.run(file, 'key-1');
    expect(send.mock.calls).toEqual([
      ['POST', '/api/customer-imports/preview', { envelope: expect.any(Function), body: file }],
      ['POST', '/api/customer-imports', { envelope: expect.any(Function), body: file, idempotencyKey: 'key-1' }],
    ]);
  });

  it('공통 표현을 요청해 report·customerImport를 풀고, 모양이 다르면 연결 실패로 본다', async () => {
    const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
    const replies = [{ report }, { customerImport: job() }, { items: [] }];
    const accepts: (string | null)[] = [];
    const api = createHttpCustomerImportApi(createHttp(async (_url, init) => {
      accepts.push(new Headers(init.headers).get('Accept'));
      return new Response(JSON.stringify({ success: true, data: replies.shift(), error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });
    }));
    const file = { fileName: 'a.csv', content: '이름\n고객' };
    expect(await api.preview(file)).toEqual(report);
    expect(await api.run(file, 'key-2')).toEqual(job());
    expect(await api.preview(file).catch((e: unknown) => e)).toBeInstanceOf(NetworkError);
    expect(accepts).toEqual(Array(3).fill(`${ENVELOPE}, application/json;q=0.9`));
  });
});
