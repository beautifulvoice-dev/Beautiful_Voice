// 완료 카드(S6) 실제 API 어댑터: 세션 경로, 본문(버전·확인한 차감안), 키 헤더, 오류를 화면이 아는 코드로. 합성 데이터만.
import type { CompletionResolveRequest } from '@bv/contracts';
import { describe, expect, it } from 'vitest';
import { createHttpActionsApi } from '@/features/actions/httpApi';
import { createHttp, HttpError, NetworkError, type Fetcher } from '@/lib/http';
import { createRetryKey } from '@/lib/retryKey';

interface Sent { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }

function fakeFetch(...replies: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetcher: Fetcher = async (url, init) => {
    sent.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined });
    const next = replies.shift();
    if (!next) throw new Error('준비한 응답이 없다');
    if (!(next instanceof Response)) throw next;
    return next;
  };
  return { api: createHttpActionsApi(createHttp(fetcher), 'shop-1'), sent };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fail = (status: number, code: string, details: unknown = {}) => json(status, { code, message: '서버 문구', details });

const CARD = 'card-1';
const card = { id: CARD, customerId: 'cust-1' } as Parameters<ReturnType<typeof createHttpActionsApi>['contact']>[0];
const request: CompletionResolveRequest = {
  action: 'approve', completionStep: 'all', cardVersion: 3, customerVersion: 7, customerName: '고객A', customerPhone: undefined,
  expectedDeduction: { instrument: 'pass', passId: 'pass-1', quantity: 1 },
};
const resolved = { outcome: 'resolved', cardStatus: 'resolved', cardVersion: 4, appointmentStatus: 'completed',
  deduction: { instrument: 'pass', passId: 'pass-1', quantity: 1, prepaidBalance: null, remainingSessions: 5 }, message: { status: 'queued' } };

describe('완료 카드 HTTP 어댑터', () => {
  it('목록은 세션 경로(/api/actions)에서 대기 카드를 끝 쪽까지 따라간다 — 주소에 매장 ID가 없다', async () => {
    const { api, sent } = fakeFetch(json(200, { items: [{ id: 'a' }], nextCursor: 'c2' }), json(200, { items: [{ id: 'b' }], nextCursor: null }));
    const page = await api.list();
    expect(page.items.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(sent.map(({ url }) => url)).toEqual(['/api/actions?status=pending&limit=100', '/api/actions?status=pending&cursor=c2&limit=100']);
  });

  it('열 쪽 이후에도 서버 커서를 돌려주고 그 위치에서 이어 읽는다', async () => {
    const { api, sent } = fakeFetch(...Array.from({ length: 11 }, (_, index) =>
      json(200, { items: [{ id: String(index) }], nextCursor: index === 10 ? null : `c${index + 1}` })));
    const first = await api.list();
    expect(first.items).toHaveLength(10);
    expect(first.nextCursor).toBe('c10');
    expect(await api.list(first.nextCursor!)).toEqual({ items: [{ id: '10' }], nextCursor: null });
    expect(sent[10]?.url).toBe('/api/actions?status=pending&cursor=c10&limit=100');
  });

  it('미리 보기는 버전과 고친 값만 보내고 키를 붙이지 않는다(읽기 전용)', async () => {
    const { api, sent } = fakeFetch(json(200, { renderedPreview: '' }));
    await api.preview(CARD, { cardVersion: 3, customerVersion: 7, walletOverride: { instrument: 'prepaid', amount: 30_000 } });
    expect(sent[0]).toMatchObject({ url: '/api/actions/card-1/preview', method: 'POST',
      body: { cardVersion: 3, customerVersion: 7, walletOverride: { instrument: 'prepaid', amount: 30_000 } } });
    expect(sent[0]!.headers['Idempotency-Key']).toBeUndefined();
  });

  it('허가는 확인한 차감안·버전을 보내고 Idempotency-Key를 붙인다. 빈 번호는 보내지 않는다', async () => {
    const { api, sent } = fakeFetch(json(200, resolved));
    expect(await api.resolve(CARD, request, 'key-1')).toEqual(resolved);
    expect(sent[0]).toMatchObject({ url: '/api/actions/card-1/resolve', method: 'POST', headers: { 'Idempotency-Key': 'key-1' } });
    expect(sent[0]!.body).toEqual({ action: 'approve', completionStep: 'all', cardVersion: 3, customerVersion: 7, customerName: '고객A',
      expectedDeduction: { instrument: 'pass', passId: 'pass-1', quantity: 1 } });
    expect(sent[0]!.body).not.toHaveProperty('customerPhone');
  });

  it('결과 모름은 같은 키로, 서버가 분명히 거절하면 새 키로 다시 보낸다', async () => {
    const { api, sent } = fakeFetch(new TypeError('끊김'), fail(409, 'VERSION_CONFLICT'), json(200, resolved));
    let n = 0;
    const retry = createRetryKey(() => `k${++n}`);
    const send = async () => {
      try { return await api.resolve(CARD, request, retry.keyFor(JSON.stringify([CARD, request]))); }
      catch (err) { if (err instanceof HttpError && err.status < 500) retry.settle(); throw err; }
    };
    await expect(send()).rejects.toBeInstanceOf(NetworkError);
    await expect(send()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await send();
    expect(sent.map(({ headers }) => headers['Idempotency-Key'])).toEqual(['k1', 'k1', 'k2']);
  });

  it.each([
    [fail(409, 'VERSION_CONFLICT'), 409, 'VERSION_CONFLICT', {}],
    [fail(409, 'COMPLETION_PREVIEW_REQUIRED', { reason: 'AMOUNT_CHANGED' }), 409, 'COMPLETION_PREVIEW_REQUIRED', { reason: 'AMOUNT_CHANGED' }],
    [fail(409, 'INVALID_TRANSITION'), 409, 'VERSION_CONFLICT', { reason: 'INVALID_TRANSITION' }],
    [fail(404, 'NOT_FOUND'), 409, 'VERSION_CONFLICT', { reason: 'NOT_FOUND' }],
    [fail(422, 'VALIDATION_FAILED', { fields: [{ field: 'customerPhone', code: 'INVALID' }] }), 422, 'VALIDATION_FAILED', { fields: [{ field: 'customerPhone', code: 'INVALID' }] }],
  ])('허가 실패는 화면이 아는 코드로 바꾼다 (%#)', async (reply, status, code, details) => {
    const { api } = fakeFetch(reply);
    const error = await api.resolve(CARD, request, 'key-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status, code, details });
  });

  it('미리 보기 중 카드가 이미 처리됐으면 버전 충돌로 알린다', async () => {
    const { api } = fakeFetch(fail(409, 'INVALID_TRANSITION'));
    await expect(api.preview(CARD, { cardVersion: 3, customerVersion: 7 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('번호·지갑은 고객 상세와 지갑 요약을 읽어 횟수권(남은 회수)·선불금을 넘긴다', async () => {
    const customer = { id: 'cust-1', name: '고객A', phone: '010-0000-0000', version: 7, active: true };
    const wallet = { customerId: 'cust-1', prepaidBalance: 20_000, passes: [
      { id: 'pass-1', name: '윤곽 관리 10회권', menuId: null, menuName: null, isPrimary: true, version: 1, remainingSessions: 6 },
    ] };
    const { api, sent } = fakeFetch(json(200, customer), json(200, wallet));
    expect(await api.contact(card)).toEqual({ phone: '010-0000-0000', passes: [{ id: 'pass-1', name: '윤곽 관리 10회권', remaining: 6 }], prepaidBalance: 20_000 });
    expect(sent.map(({ url }) => url).sort()).toEqual(['/api/shops/shop-1/customers/cust-1', '/api/wallets/cust-1']);
  });

  it('번호가 없는 고객은 phone을 null로 둔다', async () => {
    const { api } = fakeFetch(json(200, { id: 'cust-1', name: '고객D', version: 1, active: true }), json(200, { customerId: 'cust-1', prepaidBalance: 0, passes: [] }));
    expect(await api.contact(card)).toEqual({ phone: null, passes: [], prepaidBalance: 0 });
  });
});
