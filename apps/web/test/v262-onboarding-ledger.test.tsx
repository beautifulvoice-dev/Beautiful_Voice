// v2.6.2 웹 W10 종이 장부 사진(AC-WEB-64~67): 서약 → 사진 → 판독 표 → 고친 값으로 고객 장부 가져오기 한 번. 가짜 API 주입, 합성 데이터만.
import type { ImportJob, LedgerExtractResponse } from '@bv/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { CustomerImportApiProvider, type CustomerImportApi } from '@/features/customerImports/api';
import { createHttpLedgerImportApi, LedgerImportApiProvider, type LedgerImportApi } from '@/features/ledgerImport/api';
import { createHttp, HttpError } from '@/lib/http';
import { createMemorySettingsApi, SettingsApiProvider } from '@/features/settings/api';
import { routes } from '@/routes';

beforeAll(() => {
  // jsdom에는 사진 미리 보기 주소가 없다
  URL.createObjectURL = vi.fn((file: Blob) => `blob:${(file as File).name}`);
  URL.revokeObjectURL = vi.fn();
});

const row = (photoIndex: number, name: string, extra = {}) => ({
  photoIndex, box: { x: 0.1, y: 0.2, w: 0.5, h: 0.1 }, name, phone: '01000000001', prepaidBalance: 30000,
  passName: '윤곽 10회권', passRemaining: 3, memo: null, unsure: [], ...extra,
}) satisfies LedgerExtractResponse['rows'][number];
const extracted: LedgerExtractResponse = {
  rows: [row(0, '합성손님A', { unsure: ['prepaidBalance'] }), row(0, '합성손님B'), row(2, '합성손님C', { phone: null })],
  failedPhotos: [1],
};
const job: ImportJob = {
  id: '00000000-0000-4000-8000-000000000001', fileName: '종이장부_사진판독.csv', createdAt: '2026-12-12T06:00:00Z', alreadyImported: false, ignoredColumns: [],
  totals: { rows: 3, customersCreated: 2, rowsMerged: 0, rowsSkippedExisting: 0, rowsWithErrors: 1, rowsWithWarnings: 1, passesCreated: 2, openingBalances: 2 },
  rows: [
    { line: 2, status: 'created', name: '합성손님가', issues: [] },
    { line: 3, status: 'created', name: '합성손님B', issues: [] },
    { line: 4, status: 'error', name: '합성손님C', issues: [{ code: 'PHONE_MISSING', severity: 'warning', column: '전화번호' }, { code: 'BALANCE_INVALID', severity: 'error', column: '선불잔액' }] },
  ],
};

function renderPage(ledger: LedgerImportApi) {
  const importApi = { preview: vi.fn<CustomerImportApi['preview']>(), run: vi.fn<CustomerImportApi['run']>(async () => job) };
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={createMemorySettingsApi()}>
        <CustomerImportApiProvider value={importApi}>
          <LedgerImportApiProvider value={ledger}>
            <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/settings/ledger-import'] })} />
          </LedgerImportApiProvider>
        </CustomerImportApiProvider>
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
  return importApi;
}

const photo = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: 'image/jpeg' });
const photos = [photo('장부1.jpg'), photo('장부2.jpg'), photo('장부3.jpg')];

async function readPhotos(ledger: LedgerImportApi) {
  const imports = renderPage(ledger);
  await userEvent.click(await screen.findByLabelText(/장부 이관 말고는 쓰지 않고/));
  await userEvent.click(screen.getByLabelText(/괄호 숫자 = 쓴 횟수/));
  await userEvent.upload(screen.getByLabelText('장부 사진'), photos);
  await userEvent.click(screen.getByRole('button', { name: '사진 읽기' }));
  return imports;
}

describe('종이 장부 사진 가져오기', () => {
  it('AC-WEB-66 서약에 표시하지 않으면 사진 고르기 버튼이 꺼져 있다', async () => {
    renderPage({ extract: vi.fn() });
    expect(await screen.findByRole('button', { name: '사진 고르기' })).toBeDisabled();
    expect(screen.getByLabelText('장부 사진')).toBeDisabled();
    await userEvent.click(screen.getByLabelText(/장부 이관 말고는 쓰지 않고/));
    expect(screen.getByRole('button', { name: '사진 고르기' })).toBeEnabled();
  });

  it('AC-WEB-64 판독한 줄이 표로 보이고 원본 사진을 확대해 나란히 본다. 이때까지 고객은 생기지 않는다', async () => {
    const extract = vi.fn<LedgerImportApi['extract']>(async () => extracted);
    const imports = await readPhotos({ extract });
    const table = await screen.findByRole('table', { name: '읽은 줄' });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0]![0]).toEqual({ photos, tallyRule: 'paren_used' });
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(screen.getByLabelText('1번째 줄 이름')).toHaveValue('합성손님A');
    expect(screen.getByLabelText('1번째 줄 선불잔액')).toHaveAttribute('data-unsure', 'true');
    expect(screen.getByLabelText('2번째 줄 선불잔액')).not.toHaveAttribute('data-unsure');

    await userEvent.click(screen.getByRole('button', { name: '3번 사진' }));
    const zoom = screen.getByRole('figure', { name: '3번 사진 원본' });
    expect(within(zoom).getByRole('img')).toHaveAttribute('src', 'blob:장부3.jpg');
    await userEvent.click(within(zoom).getByRole('button', { name: '크게 보기' }));
    expect(within(zoom).getByRole('button', { name: '작게 보기' })).toBeInTheDocument();
    expect(imports.run).not.toHaveBeenCalled();
    expect(imports.preview).not.toHaveBeenCalled();
  });

  it('AC-WEB-67 3장 중 1장을 못 읽으면 읽은 2장의 줄과 안내가 보인다', async () => {
    await readPhotos({ extract: async () => extracted });
    expect(await screen.findByText('1장을 읽지 못했어요 · 다시 찍어 올려 주세요')).toBeInTheDocument();
    expect(screen.getByText(/사진 3장 중 2장에서 3줄을 읽었어요/)).toBeInTheDocument();
  });

  it('AC-WEB-65 두 줄을 고쳐 반영하면 고친 값으로 고객 장부 가져오기에 한 번 들어가고 줄별 결과가 보인다', async () => {
    const imports = await readPhotos({ extract: async () => extracted });
    const name = await screen.findByLabelText('1번째 줄 이름');
    await userEvent.clear(name);
    await userEvent.type(name, '합성손님가');
    const balance = screen.getByLabelText('3번째 줄 선불잔액');
    await userEvent.clear(balance);
    await userEvent.type(balance, '5만');
    await userEvent.click(screen.getByRole('button', { name: '고객 장부에 반영' }));

    expect(imports.run).toHaveBeenCalledTimes(1);
    const [file, key] = imports.run.mock.calls[0]!;
    expect(key).toEqual(expect.any(String));
    expect(file).toEqual({
      fileName: '종이장부_사진판독.csv',
      content: '이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항\r\n'
        + '합성손님가,01000000001,30000,윤곽 10회권,3,\r\n'
        + '합성손님B,01000000001,30000,윤곽 10회권,3,\r\n'
        + '합성손님C,,5만,윤곽 10회권,3,\r\n',
    });
    const result = await screen.findByRole('table', { name: '줄별 결과' });
    expect(within(result).getAllByRole('row')).toHaveLength(3);
    expect(within(result).getByText('선불잔액은 숫자로 적어 주세요(예: 30,000)')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: '읽은 줄' })).not.toBeInTheDocument();
  });

  it('반영 뒤 오류 줄만 표로 되돌려 고치고 다시 넣는다 — 들어간 줄은 다시 보내지 않는다', async () => {
    const imports = await readPhotos({ extract: async () => extracted });
    await userEvent.click(await screen.findByRole('button', { name: '고객 장부에 반영' }));
    await userEvent.click(await screen.findByRole('button', { name: '오류 줄 고치기' }));
    const table = await screen.findByRole('table', { name: '읽은 줄' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(screen.getByLabelText('1번째 줄 이름')).toHaveValue('합성손님C');
    const balance = screen.getByLabelText('1번째 줄 선불잔액');
    await userEvent.clear(balance);
    await userEvent.type(balance, '50000');
    await userEvent.click(screen.getByRole('button', { name: '고객 장부에 반영' }));
    expect(imports.run).toHaveBeenCalledTimes(2);
    expect(imports.run.mock.calls[1]![0].content).toBe('이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항\r\n합성손님C,,50000,윤곽 10회권,3,\r\n');
    expect(imports.run.mock.calls[1]![1]).not.toBe(imports.run.mock.calls[0]![1]);
  });

  it('판독 뒤 서약을 끄면 반영 버튼도 꺼진다', async () => {
    await readPhotos({ extract: async () => extracted });
    await screen.findByRole('table', { name: '읽은 줄' });
    await userEvent.click(screen.getByLabelText(/장부 이관 말고는 쓰지 않고/));
    expect(screen.getByRole('button', { name: '고객 장부에 반영' })).toBeDisabled();
  });

  it('넣기를 끈 줄은 반영하지 않는다', async () => {
    const imports = await readPhotos({ extract: async () => extracted });
    await userEvent.click(await screen.findByLabelText('2번째 줄 넣기'));
    await userEvent.click(screen.getByRole('button', { name: '고객 장부에 반영' }));
    expect(imports.run.mock.calls[0]![0].content).not.toContain('합성손님B');
  });

  it('모델 연결 실패(503)면 안내하고, 다시 누르면 같은 키로 보낸다', async () => {
    const extract = vi.fn<LedgerImportApi['extract']>(async () => { throw new HttpError(503, 'EXTRACT_UNAVAILABLE'); });
    await readPhotos({ extract });
    expect(await screen.findByRole('alert')).toHaveTextContent('지금은 사진을 읽을 수 없어요');
    await userEvent.click(screen.getByRole('button', { name: '사진 읽기' }));
    expect(extract.mock.calls[1]![1]).toBe(extract.mock.calls[0]![1]);
  });
});

describe('판독 HTTP 어댑터', () => {
  it('multipart로 사진·읽는 법·서약을 보내고 Idempotency-Key를 붙이며, application/json 공통 응답을 푼다', async () => {
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(
      JSON.stringify({ success: true, data: { ledgerExtract: extracted }, error: null }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }, // 서버가 실제로 보내는 형식
    ));
    const result = await createHttpLedgerImportApi(createHttp(fetcher)).extract({ photos, tallyRule: 'strokes_used' }, 'key-1');
    expect(result).toEqual(extracted);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('/api/ledger-imports/extract');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('key-1');
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    const body = init.body as FormData;
    expect(body.getAll('photos')).toHaveLength(3);
    expect(body.get('tallyRule')).toBe('strokes_used');
    expect(body.get('pledge')).toBe('agreed');
  });
});

describe('판독 중 사진 바꾸기', () => {
  it('판독을 기다리는 동안 사진 고르기·읽는 법이 꺼져 이전 결과가 새 사진과 섞이지 않는다', async () => {
    let finish!: (r: LedgerExtractResponse) => void;
    await readPhotos({ extract: () => new Promise((resolve) => { finish = resolve; }) });
    expect(screen.getByRole('button', { name: '사진 고르기' })).toBeDisabled();
    expect(screen.getByLabelText('장부 사진')).toBeDisabled();
    expect(screen.getByLabelText(/괄호 숫자 = 남은 횟수/)).toBeDisabled();
    finish(extracted);
    expect(await screen.findByRole('table', { name: '읽은 줄' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '사진 고르기' })).toBeEnabled();
  });
});
