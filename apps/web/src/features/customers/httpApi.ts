// 고객 창구의 실제 API 구현(#47·#48 서버, 계약 #42). 화면은 CustomerApi만 안다.
import type { FieldError } from '@bv/customers';
import type { Customer as ContractCustomer, CustomerNote as ContractNote, Page, SameNameCheckResponse } from '@bv/contracts';
import { HttpError, sessionPath, type Http } from '@/lib/http';
import { randomKey } from '@/features/settings/useSaveAction';
import { CustomerConflictError, CustomerPhoneInUseError, CustomerValidationError, NoteContentError, type CustomerApi } from './api';
import type { Customer, CustomerNote } from './model';

/** 목록을 끝까지 따라가는 상한. 1인 매장 M1 규모에서 100명 × 20쪽이면 충분하다. ASSUMPTION: 화면 쪽수 나누기는 후속. */
const PAGE = 100;
const MAX_PAGES = 20;

const toCustomer = (c: ContractCustomer): Customer => ({
  id: c.id,
  name: c.name,
  phone: c.phone ?? null,
  memo: c.memo ?? null,
  birthdate: c.birthdate ?? null,
  address: c.address ?? null,
  neighborhood: c.neighborhood ?? null,
  version: c.version,
  active: c.active,
  smsOptOut: c.smsOptOut ?? false,
  phoneKind: c.phoneKind ?? null,
});

const toNote = (n: ContractNote): CustomerNote => ({ id: n.id, content: n.content, createdSource: n.createdSource, createdAt: n.createdAt });

function toCustomerError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  if (err.code === 'VALIDATION_FAILED' && Array.isArray(err.details.fields)) {
    const fields = err.details.fields as { field: string; code: string }[];
    if (fields.some((f) => f.field === 'content')) return new NoteContentError();
    return new CustomerValidationError(fields as FieldError[]);
  }
  if (err.code === 'VERSION_CONFLICT') return new CustomerConflictError();
  if (err.code === 'PHONE_IN_USE') {
    const { customerId, active } = err.details as { customerId?: unknown; active?: unknown };
    return new CustomerPhoneInUseError(typeof customerId === 'string' ? customerId : null, typeof active === 'boolean' ? active : null);
  }
  return err;
}

// 공통 응답({ success, data, error })을 고른다. data 안의 리소스 이름을 지금 타입으로 풀어 화면 코드는 바뀌지 않는다.
// 서버가 옛 JSON으로 답해도(전환 중) 같은 값으로 읽는다(lib/http).
// 이름이 없거나 모양이 다르면 던진다 — lib/http가 연결 실패(NetworkError)로 바꿔, 화면은 "다시 시도"를 보인다.
// 서버·웹 중 한쪽만 이름을 바꿔도 알 수 없는 TypeError가 화면까지 가지 않게(#168 리뷰 🟡1).
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const resourceOf = (name: string) => (data: unknown) => {
  const resource = isRecord(data) ? data[name] : undefined;
  if (!isRecord(resource)) throw new Error(`공통 응답 data에 ${name}이 없다`);
  return resource;
};
const pageOf = (name: string) => (data: unknown) => {
  const items = isRecord(data) ? data[name] : undefined;
  const nextCursor = isRecord(data) ? data.nextCursor : undefined;
  if (!Array.isArray(items) || (nextCursor !== null && typeof nextCursor !== 'string')) throw new Error(`공통 응답 data에 ${name} 목록이 없다`);
  return { items, nextCursor };
};
const customerData = resourceOf('customer');

export function createHttpCustomerApi(http: Http): CustomerApi {
  const path = (...s: string[]) => sessionPath('customers', ...s);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toCustomerError(e)));

  return {
    async list(query, options) {
      const limit = options?.limit;
      const out: Customer[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < MAX_PAGES; i++) {
        const page: { items: ContractCustomer[]; nextCursor: string | null } = await http.get(path(), {
          envelope: pageOf('customers'),
          query: { q: query.trim(), limit: limit ?? PAGE, cursor, includeInactive: options?.includeInactive ? 'true' : undefined },
        });
        out.push(...page.items.map(toCustomer));
        cursor = page.nextCursor;
        if (!cursor || limit !== undefined) break;
      }
      return out;
    },
    async get(id) {
      try {
        // ASSUMPTION: M1에는 고객별 방문 이력 API가 없다(#42) — "이력 없음"으로 보이지 않게 null(준비 중)로 둔다.
        return { ...toCustomer(await http.get<ContractCustomer>(path(id), { envelope: customerData })), visits: null };
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      }
    },
    async checkSameName(subject) {
      const r = await http.send<SameNameCheckResponse>('POST', path('same-name-check'), {
        envelope: true,
        body: { name: subject.name, phone: subject.phone, ...(subject.id ? { excludeId: subject.id } : {}) },
      });
      // active는 그대로 둔다 — W3가 숨긴 고객을 고를 수 없게 표시한다(04 D3).
      return { needsReview: r.needsReview, candidates: r.candidates.map(({ customerId, name, phone, hint, active }) => ({ customerId, name, phone, hint, active })) };
    },
    async create(input, options) {
      const created = await mapped(http.send<ContractCustomer>('POST', path(), { envelope: customerData, body: input, idempotencyKey: options?.idempotencyKey ?? randomKey() }));
      return toCustomer(created);
    },
    async update(id, patch, options) {
      if (options?.version === undefined) throw new Error('고객 고치기에는 읽은 version이 필요하다');
      const saved = await mapped(
        http.send<ContractCustomer>('PATCH', path(id), {
          envelope: customerData,
          body: { ...patch, version: options.version },
          idempotencyKey: options.idempotencyKey ?? randomKey(),
        }),
      );
      return toCustomer(saved);
    },
    async setActive(id, active, options) {
      if (options?.version === undefined) throw new Error('활성 바꾸기에는 읽은 version이 필요하다');
      try {
        const saved = await http.send<ContractCustomer>('PUT', path(id, 'active'), {
          envelope: customerData,
          body: { version: options.version, active },
          idempotencyKey: options.idempotencyKey ?? randomKey(),
        });
        return toCustomer(saved);
      } catch (err) {
        // 이미 그 상태(다른 기기에서 먼저 바꿈) — 실패로 보지 않고 최신 행을 돌려준다.
        if (err instanceof HttpError && err.code === 'NO_CHANGE') return toCustomer(await http.get<ContractCustomer>(path(id), { envelope: customerData }));
        throw toCustomerError(err);
      }
    },
    async listNotes(customerId, cursor) {
      const page = await http.get<Page<ContractNote>>(path(customerId, 'notes'), { envelope: pageOf('notes'), query: { limit: 20, cursor: cursor ?? null } });
      return { items: page.items.map(toNote), nextCursor: page.nextCursor };
    },
    async addNote(customerId, content, options) {
      const saved = await mapped(
        http.send<ContractNote>('POST', path(customerId, 'notes'), { envelope: resourceOf('note'), body: { content }, idempotencyKey: options?.idempotencyKey ?? randomKey() }),
      );
      return toNote(saved);
    },
    async setSmsOptOut(id, smsOptOut, options) {
      if (options?.version === undefined) throw new Error('수신 거부 바꾸기에는 읽은 version이 필요하다');
      try {
        const saved = await http.send<ContractCustomer>('PUT', path(id, 'sms-opt-out'), {
          envelope: customerData,
          body: { version: options.version, smsOptOut },
          idempotencyKey: options.idempotencyKey ?? randomKey(),
        });
        return toCustomer(saved);
      } catch (err) {
        if (err instanceof HttpError && err.code === 'NO_CHANGE') return toCustomer(await http.get<ContractCustomer>(path(id), { envelope: customerData }));
        throw toCustomerError(err);
      }
    },
  };
}
