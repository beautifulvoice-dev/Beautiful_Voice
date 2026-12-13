// 고객 화면이 데이터를 가져오는 창구. 화면은 이 인터페이스만 알고, 실제 API(C-07·F-07)가 생기면 구현만 바꾼다.
// 검증·동명이인 판정은 서버와 같은 C-02 로직(@bv/customers)을 쓴다 — 웹·음성 같은 규칙(절대 규칙 4).
import type { CustomerMergeMoved, CustomerMergeRequest } from '@bv/contracts';
import {
  applyPatch,
  nameKey,
  phoneKindOf,
  validateCustomerPatch,
  validateNewCustomer,
  type CustomerInput,
  type CustomerPatch,
  type FieldError,
} from '@bv/customers';
import { checkSameName, type SameNameCheck, type Subject } from '@bv/customers/duplicates';
import { validateNoteContent } from '@bv/customers/notes';
import { createContext, useContext, useMemo } from 'react';
import { useOptionalSession } from '@/features/auth/session';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import { createHttpCustomerApi } from './httpApi';
import { hangulInitials, visitsOf, type Customer, type CustomerDetail, type CustomerListItem, type CustomerNote, type Visit, type VisitScope } from './model';
import { seedCustomers, seedCustomersWithScene } from './mockData';

export class CustomerValidationError extends Error {
  readonly errors: FieldError[];
  constructor(errors: FieldError[]) {
    super('CUSTOMER_VALIDATION');
    this.errors = errors;
  }
}

/** 409 VERSION_CONFLICT — 그사이 다른 곳에서 고쳤다. 입력은 두고 최신 값을 다시 불러와 확인한다(설계 05 D4). */
export class CustomerConflictError extends Error {
  constructor() {
    super('VERSION_CONFLICT');
  }
}

/**
 * 409 PHONE_IN_USE — 같은 매장에 같은 번호 고객이 있다(rev.3.1 1번호 1고객, 숨김 포함).
 * customerId·active로 [그 고객 보기]/[복구하고 보기]를 띄운다. 동시 저장이 DB에서 막힌 경우엔 둘 다 null(설계 D11).
 */
export class CustomerPhoneInUseError extends Error {
  readonly customerId: string | null;
  readonly active: boolean | null;
  constructor(customerId: string | null, active: boolean | null) {
    super('PHONE_IN_USE');
    this.customerId = customerId;
    this.active = active;
  }
}

/** 422 — 기록 내용이 비었다(CONTENT_REQUIRED). */
export class NoteContentError extends Error {
  constructor() {
    super('CONTENT_REQUIRED');
  }
}

/** 등록 입력. firstNote = 등록 창 "특이사항" → 같은 저장에서 첫 기록(설계 D8). */
export type NewCustomerInput = CustomerInput & { firstNote?: string | null };

/** 쓰기 요청 옵션. 실제 API는 Idempotency-Key 헤더와 읽은 version을 보낸다(절대 규칙 6, 계약 #42). */
export interface CustomerWriteOptions {
  idempotencyKey?: string;
  version?: number;
}

export interface CustomerPageOptions {
  active?: boolean;
  cursor?: string | null;
  limit?: number;
}
export interface CustomerPage {
  items: CustomerListItem[];
  nextCursor: string | null;
}
export interface VisitPage {
  items: Visit[];
  nextCursor: string | null;
}

export interface CustomerApi {
  /**
   * 이름(띄어쓰기 무시) 또는 전화번호 숫자 일부로 찾는다. 빈 검색어는 전체.
   * 기본은 활성 고객만. includeInactive면 비활성도 **포함**한다(서버 #48 includeInactive와 같은 뜻) — 비활성만 보기는 화면이 거른다.
   * 첫 쪽만 읽는다(limit 기본 100). 끝까지 따라가지 않는다 — 목록 화면은 listPage로 더 본다.
   */
  list(query: string, options?: { includeInactive?: boolean; limit?: number }): Promise<Customer[]>;
  /** 한 쪽씩 읽는다. active를 주면 그 상태 고객만(서버 active 거르기). nextCursor가 있으면 더 보기. */
  listPage(query: string, options?: CustomerPageOptions): Promise<CustomerPage>;
  get(id: string): Promise<CustomerDetail | null>;
  /**
   * 고객 예약·방문 이력(ST-M6-21·22, GET …/appointments?when). upcoming = 시작 전 예정(가까운 순),
   * past = 시작이 지난 예약(완료·취소·노쇼·예정, 최근 순) + 차감. 되돌린(voided) 예약은 없다. 고객 칸과 따로 읽는다.
   */
  listVisits(customerId: string, scope: VisitScope, options?: { cursor?: string | null; limit?: number }): Promise<VisitPage>;
  checkSameName(subject: Subject): Promise<SameNameCheck>;
  create(input: NewCustomerInput, options?: CustomerWriteOptions): Promise<Customer>;
  update(id: string, patch: CustomerPatch, options?: CustomerWriteOptions): Promise<Customer>;
  /**
   * 숨기기(삭제 대신)·되살리기(BEA-173, 고객 PATCH { active }). 예약·지갑 기록은 그대로, 예약은 취소되지 않는다(정본 M6-R9).
   * 이미 그 상태면 최신 행을 돌려준다.
   */
  setActive(id: string, active: boolean, options?: CustomerWriteOptions): Promise<Customer>;
  /**
   * 이 고객의 예정 예약 수 — 상태 예정이고 시작이 지금 이후(GET …/appointments?when=upcoming, 정본 M6-R9).
   * 숨기기 확인 창의 "예정 예약 N건이 남아 있습니다"에 쓴다. 한 쪽(100건)만 세고, 더 있으면 more.
   */
  countUpcoming(customerId: string): Promise<{ count: number; more: boolean }>;
  /**
   * 번호 합치기(POST …/{customerId}/merges, 정본 M6-R10). fromCustomerId 고객의 예약·기록·지갑·문자를 customerId 고객으로 옮기고
   * from은 숨긴다. 되돌릴 수 없다. 두 version이 지금과 다르면 CustomerConflictError.
   */
  merge(customerId: string, request: CustomerMergeRequest, options?: CustomerWriteOptions): Promise<{ customer: Customer; moved: CustomerMergeMoved }>;
  /** 누적 기록, 최신순(서버 #105). nextCursor가 있으면 더 보기. */
  listNotes(customerId: string, cursor?: string | null): Promise<{ items: CustomerNote[]; nextCursor: string | null }>;
  /** 기록 한 줄 추가. 비었으면 NoteContentError. */
  addNote(customerId: string, content: string, options?: CustomerWriteOptions): Promise<CustomerNote>;
  /**
   * 문자 수신 거부 켜기·끄기(고객 PATCH { smsOptOut }). 켜면 서버가 같은 저장 안에서 대기 문자·문자 카드를 정리한다.
   * 이미 그 상태면 최신 행을 돌려준다.
   */
  setSmsOptOut(id: string, smsOptOut: boolean, options?: CustomerWriteOptions): Promise<Customer>;
}

export interface MemorySeed {
  /** 목록 줄 지갑 요약(prepaidBalance·primaryPass)은 넣지 않으면 0·없음. */
  customers: (Customer & Partial<Pick<CustomerListItem, 'prepaidBalance' | 'primaryPass'>>)[];
  visits: Record<string, Visit[]>;
  /** 고객별 누적 기록(오래된 것부터 넣어도 된다 — 보여 줄 때 최신순). */
  notes?: Record<string, CustomerNote[]>;
}

/**
 * 서버 API 전 임시 저장소. 브라우저 메모리에만 있고 새로고침하면 처음 값으로 돌아간다.
 * ASSUMPTION: 한 매장의 데이터만 담는다. 매장 격리(shop_id)는 실제 API가 로그인 정보로 보장한다(F-03·F-04).
 */
export function createMemoryCustomerApi(seed: MemorySeed = seedCustomers()): CustomerApi {
  const customers = seed.customers.map((c) => ({ ...c }));
  let nextId = customers.length + 1;
  const find = (id: string) => customers.find((c) => c.id === id);
  const out = (c: Customer): Customer => ({ ...c, phoneKind: phoneKindOf(c.phone) });
  // 실제 서버와 같은 1번호 1고객 규칙(숨김 포함). 자기 자신은 뺀다.
  const refuseTakenPhone = (phone: string | null, selfId?: string) => {
    const taken = phone && customers.find((c) => c.phone === phone && c.id !== selfId);
    if (taken) throw new CustomerPhoneInUseError(taken.id, taken.active !== false);
  };
  /** 누적 기록(rev.3.1). 등록의 firstNote가 첫 기록이 된다. */
  const notes: Record<string, CustomerNote[]> = Object.fromEntries(Object.entries(seed.notes ?? {}).map(([k, v]) => [k, [...v]]));
  // 016과 같게: 예전 특이사항(memo)이 있고 기록이 없으면 첫 기록(migrated)으로 보인다.
  for (const c of customers) {
    if (c.memo && !notes[c.id]) notes[c.id] = [{ id: `n-mig-${c.id}`, content: c.memo, createdAt: '2026-11-01T00:00:00Z' }];
  }
  let nextNote = 1;
  // 서버 검색(M6-R11)과 같은 규칙: 이름 1 → 초성 2(자음만 친 검색어) → 번호 뒷자리 4자리 이상·전체 번호 3 → 동네 4, 같은 순위는 이름순.
  const search = (query: string, keep: (c: Customer) => boolean) => {
    const q = query.trim();
    const key = nameKey(q);
    const jamo = q.replace(/\s/gu, '');
    const initials = /^[ㄱ-ㅎ]+$/u.test(jamo) ? jamo : null;
    const digits = q.replace(/\D/g, '');
    const rank = (c: Customer) => {
      if (!q) return 0;
      if (nameKey(c.name).includes(key)) return 1;
      if (initials && hangulInitials(c.name).includes(initials)) return 2;
      if (digits.length >= 4 && (c.phone ?? '').endsWith(digits)) return 3;
      if (c.neighborhood && nameKey(c.neighborhood).includes(key)) return 4;
      return null;
    };
    return customers
      .filter(keep)
      .map((c) => ({ c, r: rank(c) }))
      .filter((x): x is { c: Customer; r: number } => x.r !== null)
      .sort((a, b) => a.r - b.r || a.c.name.localeCompare(b.c.name, 'ko'))
      .map((x) => x.c);
  };
  const pushNote = (customerId: string, content: string) => {
    const note: CustomerNote = { id: `n-mem-${nextNote++}`, content, createdAt: new Date().toISOString() };
    (notes[customerId] ??= []).push(note);
    return note;
  };

  return {
    async list(query, options) {
      return search(query, (c) => options?.includeInactive || c.active !== false).slice(0, options?.limit ?? 100).map(out);
    },
    async listPage(query, options) {
      // 커서는 앞에서 몇 명째인지(메모리 저장소 전용). 실제 서버는 이름순 keyset 커서.
      const all = search(query, (c) => options?.active === undefined || (c.active !== false) === options.active);
      const from = Number(options?.cursor ?? 0);
      const to = from + (options?.limit ?? 100);
      const items = all.slice(from, to).map((c) => {
        const seeded = find(c.id);
        return { ...out(c), prepaidBalance: seeded?.prepaidBalance ?? 0, primaryPass: seeded?.primaryPass ?? null };
      });
      return { items, nextCursor: to < all.length ? String(to) : null };
    },
    async get(id) {
      const c = find(id);
      return c ? out(c) : null;
    },
    async listVisits(customerId, scope, options) {
      if (!find(customerId)) throw new Error('CUSTOMER_NOT_FOUND');
      // 커서는 앞에서 몇 건째인지(메모리 저장소 전용). 실제 서버는 시작 시각 keyset 커서.
      const all = visitsOf(seed.visits[customerId] ?? [], scope);
      const from = Number(options?.cursor ?? 0);
      const to = from + (options?.limit ?? 20);
      return { items: all.slice(from, to), nextCursor: to < all.length ? String(to) : null };
    },
    async checkSameName(subject) {
      return checkSameName(subject, customers);
    },
    async create(input) {
      const r = validateNewCustomer(input);
      if (!r.ok) throw new CustomerValidationError(r.errors);
      refuseTakenPhone(r.value.phone);
      const created = { id: `c${nextId++}`, ...r.value, active: true, smsOptOut: false };
      customers.push(created);
      const first = input.firstNote?.trim();
      if (first) pushNote(created.id, first);
      return out(created);
    },
    async update(id, patch) {
      const c = find(id);
      if (!c) throw new Error('CUSTOMER_NOT_FOUND');
      const r = validateCustomerPatch(patch);
      if (!r.ok) throw new CustomerValidationError(r.errors);
      if (r.value.phone !== undefined && r.value.phone !== c.phone) refuseTakenPhone(r.value.phone, id);
      Object.assign(c, applyPatch(c, r.value));
      return out(c);
    },
    async merge(customerId, request) {
      const [to, from] = [find(customerId), find(request.fromCustomerId)];
      if (!to || !from || to === from) throw new Error('CUSTOMER_NOT_FOUND');
      const moved = { appointments: (seed.visits[from.id] ?? []).length, notes: (notes[from.id] ?? []).length, walletEntries: 0, passes: 0, smsMessages: 0, cards: 0 };
      seed.visits[to.id] = [...(seed.visits[to.id] ?? []), ...(seed.visits[from.id] ?? [])];
      notes[to.id] = [...(notes[to.id] ?? []), ...(notes[from.id] ?? [])];
      delete seed.visits[from.id];
      delete notes[from.id];
      from.active = false;
      to.active = true;
      return { customer: out(to), moved };
    },
    async setActive(id, active) {
      const c = find(id);
      if (!c) throw new Error('CUSTOMER_NOT_FOUND');
      c.active = active;
      return out(c);
    },
    async countUpcoming(customerId) {
      if (!find(customerId)) throw new Error('CUSTOMER_NOT_FOUND');
      const now = Date.now();
      const count = (seed.visits[customerId] ?? []).filter((v) => v.status === 'scheduled' && Date.parse(v.startsAt) > now).length;
      return { count, more: false };
    },
    async listNotes(customerId) {
      if (!find(customerId)) throw new Error('CUSTOMER_NOT_FOUND');
      const items = [...(notes[customerId] ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      return { items, nextCursor: null };
    },
    async addNote(customerId, content) {
      if (!find(customerId)) throw new Error('CUSTOMER_NOT_FOUND');
      const checked = validateNoteContent(content);
      if (!checked.ok) throw new NoteContentError();
      return { ...pushNote(customerId, checked.value) };
    },
    async setSmsOptOut(id, smsOptOut) {
      const c = find(id);
      if (!c) throw new Error('CUSTOMER_NOT_FOUND');
      c.smsOptOut = smsOptOut;
      return out(c);
    },
  };
}

const CustomerApiContext = createContext<CustomerApi | null>(null);
export const CustomerApiProvider = CustomerApiContext.Provider;

let fakeApi: CustomerApi | null = null;
/** 주입한 것(테스트) → 명시적 가짜 모드면 메모리 → 아니면 로그인한 매장의 실제 API(설계 05 D2). */
export function useCustomerApi(): CustomerApi {
  const injected = useContext(CustomerApiContext);
  const shopId = useOptionalSession()?.shopId;
  return useMemo(() => {
    if (injected) return injected;
    if (FAKE_API) return (fakeApi ??= createMemoryCustomerApi(seedCustomersWithScene()));
    if (!shopId) throw new Error('useCustomerApi는 RequireSession 안에서만 쓴다');
    return createHttpCustomerApi(http);
  }, [injected, shopId]);
}
