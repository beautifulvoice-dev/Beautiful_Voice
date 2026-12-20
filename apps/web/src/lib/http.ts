import type { JsonSuccess } from '@bv/contracts';
import { readCache } from './readCache';

// 웹 공통 HTTP 요청부(설계 05 D1). 같은 출처 상대 경로, 경로·쿼리 인코딩, JSON·빈 204, 취소 신호, 오류 {code,message,details} 해석.
// 세션 쿠키(HttpOnly)는 브라우저가 붙인다. 화면 문구는 고르지 않는다 — 기능 어댑터·화면이 code를 보고 고른다.
// 요청·응답 본문(고객 이름·검색어 등)을 로그에 남기지 않는다(절대 규칙 8).

/** 서버가 답한 실패(4xx·5xx). code는 계약의 오류 코드, 본문을 못 읽으면 'UNKNOWN'. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

/** 응답을 받지 못함(연결 끊김 등). 쓰기라면 서버에 닿았는지 알 수 없다 → 같은 요청·같은 키로만 다시 보낸다(설계 05 D5). */
export class NetworkError extends Error {
  constructor() {
    super('NETWORK');
    this.name = 'NetworkError';
  }
}

const ENVELOPE_MEDIA_TYPE = 'application/vnd.beautifulvoice.envelope+json';

// 쓰는 도중 로그인이 끝나면(401) 화면마다 따로 처리하지 않고 한 곳에서 로그인 화면으로 보낸다(12/07 멘토 피드백, M2-R10).
// RequireSession이 로그인한 동안만 건다. 호출한 쪽에는 그대로 HttpError(401)를 던진다.
let unauthorizedHandler: (() => void) | null = null;

/** 401 응답을 받으면 부를 함수를 건다. 돌려준 함수로 푼다(그사이 다른 함수가 걸렸으면 그대로 둔다). */
export function onUnauthorized(handler: () => void): () => void {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** 쓰기 요청의 Idempotency-Key(절대 규칙 6). */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** 예전 서버의 JSON 응답도 같은 도메인 값으로 읽는다. */
  envelope?: true | ((data: unknown) => unknown);
}

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface Http {
  get<T>(path: string, options?: Omit<RequestOptions, 'body' | 'idempotencyKey'>): Promise<T>;
  send<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, options?: RequestOptions): Promise<T>;
}

/** '/api/…' — 매장은 로그인 세션으로 결정한다. */
export function sessionPath(...segments: string[]): string {
  return ['/api', ...segments.map((segment) => encodeURIComponent(segment))].join('/');
}

function withQuery(path: string, query: Query | undefined): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 공통 응답 data 안의 리소스 하나. 이름이 없거나 모양이 다르면 던진다 — 아래 request가 연결 실패(NetworkError)로 바꿔,
 *  서버·웹 중 한쪽만 이름을 바꿔도 알 수 없는 TypeError가 화면까지 가지 않는다(#168 리뷰 🟡1). */
export const resourceOf = (name: string) => (data: unknown) => {
  const resource = isRecord(data) ? data[name] : undefined;
  if (!isRecord(resource)) throw new Error(`공통 응답 data에 ${name}이 없다`);
  return resource;
};

/** 공통 응답 data 안의 목록. 옛 JSON({ items })과 같은 모양으로 돌려줘 화면 코드는 그대로다. 모양이 다르면 던진다(위와 같은 이유). */
export const listOf = (name: string) => (data: unknown) => {
  const items = isRecord(data) ? data[name] : undefined;
  if (!Array.isArray(items) || !items.every(isRecord)) throw new Error(`공통 응답 data에 ${name} 목록이 없다`);
  return { items };
};

export function envelopeField(name: string) {
  return (data: unknown) => {
    const value = (data as Record<string, unknown> | null)?.[name];
    // 감싼 성공인데 리소스가 없으면 결과 모름으로 본다(request의 catch가 NetworkError로 바꾼다).
    if (typeof value !== 'object' || value === null) throw new Error(`공통 응답 data에 ${name}이 없다`);
    return value;
  };
}

export function createHttp(fetcher: Fetcher = (input, init) => fetch(input, init)): Http {
  async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: options.envelope ? `${ENVELOPE_MEDIA_TYPE}, application/json;q=0.9` : 'application/json',
    };
    // 사진 올리기(multipart)는 브라우저가 경계(boundary)와 함께 Content-Type을 붙인다.
    const form = options.body instanceof FormData;
    if (options.body !== undefined && !form) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    let response: Response;
    try {
      response = await fetcher(withQuery(path, options.query), {
        method,
        headers,
        credentials: 'same-origin',
        body: options.body === undefined ? undefined : form ? (options.body as FormData) : JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name === 'AbortError') throw err;
      throw new NetworkError();
    }
    if (response.status === 204) return undefined as T;
    if (response.status === 401) unauthorizedHandler?.();
    if (!response.ok) {
      type ErrorBody = { code?: unknown; details?: unknown };
      const payload = (await response.json().catch(() => null)) as (ErrorBody & { error?: ErrorBody }) | null;
      const body = payload?.error ?? payload;
      const code = typeof body?.code === 'string' ? body.code : 'UNKNOWN';
      const details = body?.details && typeof body.details === 'object' ? (body.details as Record<string, unknown>) : {};
      throw new HttpError(response.status, code, details);
    }
    try {
      const payload: unknown = await response.json();
      if (options.envelope && response.headers.get('content-type')?.split(';')[0] === ENVELOPE_MEDIA_TYPE) {
        const wrapped = payload as Partial<JsonSuccess<unknown>> | null;
        if (wrapped?.success !== true || wrapped.error !== null || !Object.hasOwn(wrapped, 'data')) throw new NetworkError();
        return (options.envelope === true ? wrapped.data : options.envelope(wrapped.data)) as T;
      }
      return payload as T;
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name === 'AbortError') throw err;
      // 성공 헤더는 왔지만 본문을 끝까지 못 받음 — 서버는 저장했을 수 있다. 결과 모름으로 보고
      // 같은 경로·본문·키로 다시 보내게 한다(설계 05 D5: 서버가 처음 응답을 재생한다).
      throw new NetworkError();
    }
  }
  return {
    get: (path, options) => request('GET', path, options),
    // 쓰기는 앞뒤로 조회 캐시를 버린다 — 쓰는 동안 시작한 조회가 쓰기 전 값을 기억하지 않게.
    send: async (method, path, options) => {
      readCache.clear();
      try {
        return await request(method, path, options);
      } finally {
        readCache.clear();
      }
    },
  };
}

export const http = createHttp();
