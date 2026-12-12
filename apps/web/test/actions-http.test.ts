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
  return { api: createHttpActionsApi(createHttp(fetcher)), sent };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
/** 서버가 공통 표현으로 답한 성공·실패({ success, data, error }). */
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data, error: null }), { status: 200, headers: { 'Content-Type': ENVELOPE } });
const fail = (status: number, code: string, details: unknown = {}) => new Response(
  JSON.stringify({ success: false, data: null, error: { code, message: '서버 문구', details } }), { status, headers: { 'Content-Type': ENVELOPE } });

const CARD = 'card-1';
const card = { id: CARD, customerId: 'cust-1' } as Parameters<ReturnType<typeof createHttpActionsApi>['phone']>[0];
const request: CompletionResolveRequest = {
  action: 'approve', completionStep: 'all', cardVersion: 3, customerVersion: 7, customerName: '고객A', customerPhone: undefined,
  expectedDeduction: { instrument: 'pass', passId: 'pass-1', quantity: 1 },
};
const resolved = { outcome: 'resolved', cardStatus: 'resolved', cardVersion: 4, appointmentStatus: 'completed',
  deduction: { instrument: 'pass', passId: 'pass-1', quantity: 1, prepaidBalance: null, remainingSessions: 5 }, message: { status: 'queued' } };

describe('완료 카드 HTTP 어댑터', () => {
  it('카드 목록은 한 쪽만 받고, 실패하면 같은 서버 커서부터 다시 요청한다', async () => {
    const { api, sent } = fakeFetch(
      ok({ actions: [{ id: 'a' }], nextCursor: 'c2' }),
      fail(503, 'UNAVAILABLE'),
      ok({ actions: [{ id: 'b' }], nextCursor: null }),
    );
    const first = await api.list();
    expect(first).toEqual({ items: [{ id: 'a' }], nextCursor: 'c2' });
    expect(sent.map(({ url }) => url)).toEqual(['/api/actions?status=pending&limit=100']);
    await expect(api.list(first.nextCursor!)).rejects.toMatchObject({ status: 503 });
    expect(await api.list(first.nextCursor!)).toEqual({ items: [{ id: 'b' }], nextCursor: null });
    expect(sent.slice(1).map(({ url }) => url)).toEqual(Array(2).fill('/api/actions?status=pending&cursor=c2&limit=100'));
    expect(sent.every(({ headers }) => headers.Accept?.startsWith(ENVELOPE))).toBe(true);
  });

  it('공통 응답 data 모양이 다르면 연결 실패로 보고 같은 커서로 다시 받는다. 옛 JSON 응답도 같은 페이지로 읽는다', async () => {
    const { api, sent } = fakeFetch(
      ok({ items: [{ id: 'b' }], nextCursor: null }),
      json(200, { items: [{ id: 'b' }], nextCursor: null }),
    );
    await expect(api.list('c2')).rejects.toBeInstanceOf(NetworkError);
    expect(await api.list('c2')).toEqual({ items: [{ id: 'b' }], nextCursor: null });
    expect(new Set(sent.map(({ url }) => url)).size).toBe(1);
  });

  it('미리 보기는 버전과 고친 값만 보내고 키를 붙이지 않는다(읽기 전용)', async () => {
    const { api, sent } = fakeFetch(ok({ renderedPreview: '' }));
    await api.preview(CARD, { cardVersion: 3, customerVersion: 7, walletOverride: { instrument: 'prepaid', amount: 30_000 } });
    expect(sent[0]).toMatchObject({ url: '/api/actions/card-1/preview', method: 'POST',
      body: { cardVersion: 3, customerVersion: 7, walletOverride: { instrument: 'prepaid', amount: 30_000 } } });
    expect(sent[0]!.headers['Idempotency-Key']).toBeUndefined();
  });

  it('수락은 확인한 차감안·버전을 보내고 Idempotency-Key를 붙인다. 빈 번호는 보내지 않는다', async () => {
    const { api, sent } = fakeFetch(ok(resolved));
    expect(await api.resolve(CARD, request, 'key-1')).toEqual(resolved);
    expect(sent[0]).toMatchObject({ url: '/api/actions/card-1/resolve', method: 'POST', headers: { 'Idempotency-Key': 'key-1' } });
    expect(sent[0]!.headers.Accept).toMatch(/^application\/vnd\.beautifulvoice\.envelope\+json/);
    expect(sent[0]!.body).toEqual({ action: 'approve', completionStep: 'all', cardVersion: 3, customerVersion: 7, customerName: '고객A',
      expectedDeduction: { instrument: 'pass', passId: 'pass-1', quantity: 1 } });
    expect(sent[0]!.body).not.toHaveProperty('customerPhone');
  });

  it('[치우기]는 본 카드 버전을 soft로 보내고 키를 붙인다. 이미 처리된 카드는 "그사이 바뀜"으로 바꾼다', async () => {
    const { api, sent } = fakeFetch(ok({ status: 'dismissing', undoUntil: '2026-12-08T03:00:03.000Z', cardVersion: 4 }), fail(409, 'INVALID_TRANSITION'));
    await api.dismiss(CARD, 3, 'key-d');
    expect(sent[0]).toMatchObject({ url: '/api/actions/card-1/dismiss', method: 'POST', headers: { 'Idempotency-Key': 'key-d' },
      body: { mode: 'soft', cardVersion: 3 } });
    await expect(api.dismiss(CARD, 3, 'key-e')).rejects.toMatchObject({ status: 409, code: 'VERSION_CONFLICT' });
  });

  it('결과 모름은 같은 키로, 서버가 분명히 거절하면 새 키로 다시 보낸다', async () => {
    const { api, sent } = fakeFetch(new TypeError('끊김'), fail(409, 'VERSION_CONFLICT'), ok(resolved));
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
  ])('수락 실패는 화면이 아는 코드로 바꾼다 (%#)', async (reply, status, code, details) => {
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
    const wallet = { prepaidBalance: 20_000, passes: [
      { id: 'pass-1', name: '윤곽 관리 10회권', menuId: null, menuName: null, isPrimary: true, version: 1, remainingSessions: 6 },
    ] };
    const { api, sent } = fakeFetch(json(200, customer), json(200, { success: true, data: { wallet }, error: null }));
    expect(await Promise.all([api.phone(card), api.wallet(card.customerId)])).toEqual(['010-0000-0000', wallet]);
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual(['GET /api/customers/cust-1', 'GET /api/customers/cust-1/wallet']);
  });

  it('병합 카드: 남는 고객 version은 따로 읽고, 합치기는 받은 version을 그대로 보낸다(다시 보내도 같은 본문, #291 리뷰)', async () => {
    const mergeCard = { id: CARD, customerId: 'cust-1', customerVersion: 2, conflictingCustomer: { id: 'cust-9', name: '고객J', phone: null, active: true } } as Parameters<ReturnType<typeof createHttpActionsApi>['mergeCustomers']>[0];
    const merged = { customer: { id: 'cust-9', name: '고객J', version: 6, active: true }, moved: { appointments: 0, notes: 0, walletEntries: 0, passes: 0, smsMessages: 0, cards: 1 } };
    const { api, sent } = fakeFetch(json(200, { id: 'cust-9', name: '고객J', version: 5, active: true }), new Error('끊김'), ok(merged));
    expect(await api.mergeTargetVersion(mergeCard)).toBe(5);
    await expect(api.mergeCustomers(mergeCard, 5, 'k-1')).rejects.toBeInstanceOf(NetworkError);
    await api.mergeCustomers(mergeCard, 5, 'k-1');
    const body = { fromCustomerId: 'cust-1', fromCustomerVersion: 2, customerVersion: 5, actionCardId: CARD };
    expect(sent.map(({ method, url, body: b, headers }) => [method, url, b, headers['Idempotency-Key']])).toEqual([
      ['GET', '/api/customers/cust-9', undefined, undefined],
      ['POST', '/api/customers/cust-9/merges', body, 'k-1'],
      ['POST', '/api/customers/cust-9/merges', body, 'k-1'],
    ]);
  });

  it('번호가 없는 고객은 phone을 null로 둔다', async () => {
    const { api } = fakeFetch(json(200, { id: 'cust-1', name: '고객D', version: 1, active: true }));
    expect(await api.phone(card)).toBeNull();
  });
});
