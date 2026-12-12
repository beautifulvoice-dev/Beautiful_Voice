// 고객 창구의 실제 API 구현(#47·#48 서버, 계약 #42). 화면은 CustomerApi만 안다.
import type { FieldError } from '@bv/customers';
import type {
  AppointmentListResponse, Customer as ContractCustomer, CustomerAppointment, CustomerAppointmentListResponse, CustomerListItem as ContractListItem,
  CustomerMergeResponse, CustomerNote as ContractNote, Page, SameNameCheckResponse,
} from '@bv/contracts';
import { HttpError, isRecord, resourceOf, sessionPath, type Http } from '@/lib/http';
import { randomKey } from '@/features/settings/useSaveAction';
import { CustomerConflictError, CustomerPhoneInUseError, CustomerValidationError, NoteContentError, type CustomerApi } from './api';
import type { Customer, CustomerListItem, CustomerNote, Visit } from './model';

/** list의 기본 한 쪽 크기(서버 최대 100). 목록 화면은 listPage로 쪽마다 더 본다. */
const PAGE = 100;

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

const toVisit = (a: CustomerAppointment): Visit => ({
  id: a.id, startsAt: a.startAt, menu: a.menuName, status: a.status, ...(a.deductions ? { deductions: a.deductions } : {}),
});

const toNote = (n: ContractNote): CustomerNote => ({ id: n.id, content: n.content, createdAt: n.createdAt });

// 지갑 요약이 없는 옛 서버(배포 전환 중)면 0·없음으로 읽는다.
const toListItem = (c: ContractListItem): CustomerListItem => ({
  ...toCustomer(c), prepaidBalance: c.prepaidBalance ?? 0, primaryPass: c.primaryPass ?? null,
});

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
// 이름이 없거나 모양이 다르면 던진다 — lib/http가 연결 실패(NetworkError)로 바꿔, 화면은 "다시 시도"를 보인다(#168 리뷰 🟡1).
export const pageOf = (name: string) => (data: unknown) => {
  const items = isRecord(data) ? data[name] : undefined;
  const nextCursor = isRecord(data) ? data.nextCursor : undefined;
  if (!Array.isArray(items) || (nextCursor !== null && typeof nextCursor !== 'string')) throw new Error(`공통 응답 data에 ${name} 목록이 없다`);
  return { items, nextCursor };
};
const customerData = resourceOf('customer');

export function createHttpCustomerApi(http: Http): CustomerApi {
  const path = (...s: string[]) => sessionPath('customers', ...s);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toCustomerError(e)));
  const patchFlag = async (id: string, flag: { active: boolean } | { smsOptOut: boolean }, version: number, idempotencyKey?: string) =>
    toCustomer(await mapped(http.send<ContractCustomer>('PATCH', path(id), {
      envelope: customerData, body: { ...flag, version }, idempotencyKey: idempotencyKey ?? randomKey(),
    })));
  const getPage = async (
    query: string, extra: { limit?: number; cursor?: string | null; includeInactive?: string; active?: boolean },
  ): Promise<{ items: CustomerListItem[]; nextCursor: string | null }> => {
    const page: { items: ContractListItem[]; nextCursor: string | null } = await http.get(path(), {
      envelope: pageOf('customers'),
      query: { q: query.trim(), ...extra, limit: extra.limit ?? PAGE },
    });
    return { items: page.items.map(toListItem), nextCursor: page.nextCursor };
  };

  return {
    async list(query, options) {
      const page = await getPage(query, { limit: options?.limit, includeInactive: options?.includeInactive ? 'true' : undefined });
      return page.items;
    },
    async listPage(query, options) {
      return getPage(query, { limit: options?.limit, cursor: options?.cursor ?? null, active: options?.active });
    },
    async get(id) {
      try {
        return toCustomer(await http.get<ContractCustomer>(path(id), { envelope: customerData }));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      }
    },
    async listVisits(customerId, scope, options) {
      // 예약 목록처럼 늘 공통 응답이라 envelope을 고르지 않는다(countUpcoming과 같음).
      const { data } = await http.get<CustomerAppointmentListResponse>(path(customerId, 'appointments'), {
        query: { when: scope, limit: options?.limit ?? 20, cursor: options?.cursor ?? null },
      });
      return { items: data.appointments.map(toVisit), nextCursor: data.nextCursor };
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
    // 숨김·수신 거부도 고객 PATCH의 칸이다(api-rules R2). 이미 그 값이면 서버가 지금 행을 그대로 돌려준다.
    async setActive(id, active, options) {
      if (options?.version === undefined) throw new Error('활성 바꾸기에는 읽은 version이 필요하다');
      return patchFlag(id, { active }, options.version, options.idempotencyKey);
    },
    async countUpcoming(customerId) {
      // 예약 목록처럼 늘 공통 응답이라 envelope을 고르지 않는다(calendar/httpApi와 같음).
      const { data } = await http.get<AppointmentListResponse>(path(customerId, 'appointments'), { query: { when: 'upcoming', limit: PAGE } });
      return { count: data.appointments.length, more: data.nextCursor !== null };
    },
    async merge(customerId, request, options) {
      // 늘 공통 응답이다(예약 목록처럼). 실패는 lib/http가 error.code로 던지고 mapped가 VERSION_CONFLICT를 CustomerConflictError로 바꾼다.
      const { data } = await mapped(http.send<CustomerMergeResponse>('POST', path(customerId, 'merges'), {
        body: request, idempotencyKey: options?.idempotencyKey ?? randomKey(),
      }));
      return { customer: toCustomer(data.customer), moved: data.moved };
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
      return patchFlag(id, { smsOptOut }, options.version, options.idempotencyKey);
    },
  };
}
