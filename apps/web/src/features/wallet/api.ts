// 고객 지갑 창구(S4 서버 #94, wallet.openapi.yaml). 화면은 이 인터페이스만 안다.
// 매장은 로그인 세션으로 정해진다(ADR-0009 A단계) — 주소·본문에 매장 ID가 없다.
import type { CustomerPass, PassInput, WalletEntryInput, WalletEntryRecorded } from '@bv/contracts';
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { http, HttpError, NetworkError } from '@/lib/http';
import { createHttpWalletApi } from './httpApi';
import { seedWallet } from './mockData';
import type { PassSummary, WalletEntry, WalletItem, WalletProblem, WalletSummary } from './model';

export interface WalletWriteOptions {
  /** Idempotency-Key(절대 규칙 6). 같은 요청을 다시 보낼 때는 같은 키. */
  idempotencyKey: string;
}

export interface WalletApi {
  summary(customerId: string): Promise<WalletSummary>;
  /** 한 항목의 거래, 최신순. nextCursor가 있으면 더 보기. */
  entries(customerId: string, item: WalletItem, cursor?: string | null): Promise<{ items: WalletEntry[]; nextCursor: string | null }>;
  /** 결제·차감. value는 양수, 부호는 서버가 정한다. */
  record(input: WalletEntryInput, options: WalletWriteOptions): Promise<WalletEntryRecorded>;
  /** 횟수권 구매·발급(+N회 결제를 함께 기록). 선불금은 바뀌지 않는다. */
  issuePass(input: PassInput, options: WalletWriteOptions): Promise<CustomerPass>;
}

/** 저장 실패 → 화면 문구. 필드 NOT_FOUND는 고르던 항목이 사라진 것이라 요약을 다시 불러온다(설계 13 §5). */
export function toWalletProblem(err: unknown): WalletProblem {
  if (err instanceof NetworkError || (err instanceof HttpError && err.status >= 500)) {
    return { message: '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.', resultUnknown: true };
  }
  if (err instanceof HttpError && err.status === 409) {
    return { message: '그사이 다른 곳에서 지갑이 바뀌었어요. 최신 내용을 다시 불러왔으니 확인해 주세요.', reload: true };
  }
  if (err instanceof HttpError && err.code === 'VALIDATION_FAILED' && Array.isArray(err.details.fields)) {
    const fields = err.details.fields as { field: string; code: string }[];
    const has = (field: string, code?: string) => fields.some((f) => f.field === field && (!code || f.code === code));
    if (has('passId', 'NOT_FOUND')) return { message: '횟수권을 찾지 못했어요. 다시 골라 주세요.', reload: true };
    if (has('menuId', 'NOT_FOUND')) return { message: '메뉴를 찾지 못했어요. 다시 골라 주세요.' };
    if (has('customerId', 'NOT_FOUND')) return { message: '고객 정보를 찾지 못했어요. 고객 목록에서 다시 열어 주세요.' };
    if (has('value') || has('sessions')) return { message: '1 이상의 숫자로 적어 주세요.' };
    if (has('name')) return { message: '횟수권 이름을 적어 주세요.' };
  }
  return { message: '저장하지 못했어요. 다시 시도해 주세요.' };
}

type StoredEntry = WalletEntry & { customerId: string };

export interface MemoryWalletSeed {
  passes: (Omit<PassSummary, 'remainingSessions'> & { customerId: string })[];
  entries: Omit<StoredEntry, 'id' | 'appointmentId' | 'cycleSeq' | 'reversesEntryId' | 'cancellableUntil' | 'version' | 'updatedAt'>[];
}

const PAGE = 20;
const invalid = (field: string, code: string) => new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field, code }] });
const isValue = (v: number) => Number.isInteger(v) && v >= 1 && v <= 2_147_483_647;

/** 서버 전 가짜 저장소. 잔액은 서버처럼 거래 합계로 계산하고, 음수도 그대로 둔다. 실패는 서버와 같은 HttpError로 낸다. */
export function createMemoryWalletApi(seed: MemoryWalletSeed = seedWallet()): WalletApi {
  const passes = seed.passes.map((p) => ({ ...p }));
  let n = 0;
  const entries: StoredEntry[] = seed.entries.map((e) => ({ ...e, id: `w${++n}`, appointmentId: null, cycleSeq: null, reversesEntryId: null, cancellableUntil: null, version: 1, updatedAt: e.createdAt }));
  const done = new Map<string, unknown>();
  const once = async <T,>(key: string, write: () => T): Promise<T> => {
    if (!done.has(key)) done.set(key, write());
    return structuredClone(done.get(key) as T);
  };
  const sum = (customerId: string, passId: string | null) =>
    entries.filter((e) => e.customerId === customerId && e.passId === passId).reduce((t, e) => t + e.signedDelta, 0);
  const add = (e: Omit<StoredEntry, 'id' | 'appointmentId' | 'cycleSeq' | 'reversesEntryId' | 'cancellableUntil' | 'version' | 'createdAt' | 'updatedAt'>) => {
    const at = new Date().toISOString();
    const row: StoredEntry = { ...e, id: `w${++n}`, appointmentId: null, cycleSeq: null, reversesEntryId: null, cancellableUntil: null, version: 1, createdAt: at, updatedAt: at };
    entries.push(row);
    return row;
  };
  return {
    async summary(customerId) {
      // 서버와 같은 순서: 대표 먼저, 그다음 발급순.
      const mine = passes.filter((p) => p.customerId === customerId).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
      const shown = mine.map((p): PassSummary => ({
        id: p.id, name: p.name, menuId: p.menuId, menuName: p.menuName, isPrimary: p.isPrimary, version: p.version, remainingSessions: sum(customerId, p.id),
      }));
      return { prepaidBalance: sum(customerId, null), passes: shown };
    },
    async entries(customerId, item, cursor) {
      const passId = item.unitType === 'sessions' ? item.passId : null;
      const all = entries.filter((e) => e.customerId === customerId && e.passId === passId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      const from = cursor ? Number(cursor) : 0;
      const next = from + PAGE < all.length ? String(from + PAGE) : null;
      const items = all.slice(from, from + PAGE).map(({ customerId, ...entry }) => {
        void customerId;
        return entry;
      });
      return { items, nextCursor: next };
    },
    record(input, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        if (!isValue(input.value)) throw invalid('value', 'INVALID_VALUE');
        const passId = input.unitType === 'sessions' ? input.passId ?? null : null;
        if (input.unitType === 'sessions' && !passes.some((p) => p.id === passId && p.customerId === input.customerId)) throw invalid('passId', 'NOT_FOUND');
        const signedDelta = input.label === 'deduct' ? -input.value : input.value;
        const row = add({ customerId: input.customerId, unitType: input.unitType, passId, label: input.label, signedDelta, memo: input.memo ?? null });
        const after = sum(input.customerId, passId);
        return { ...row, prepaidBalance: passId ? null : after, remainingSessions: passId ? after : null };
      });
    },
    issuePass(input, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        if (!input.name.trim()) throw invalid('name', 'REQUIRED');
        if (!isValue(input.sessions)) throw invalid('sessions', 'INVALID_VALUE');
        if (input.isPrimary) for (const p of passes) if (p.customerId === input.customerId) p.isPrimary = false;
        // ASSUMPTION: 가짜 모드는 메뉴 이름을 모른다(설정 가짜와 따로 산다) — 발급 당시 메뉴 이름은 비워 둔다.
        const pass = { id: `p-mem-${++n}`, customerId: input.customerId, name: input.name.trim(), menuId: input.menuId, menuName: null, isPrimary: input.isPrimary === true, version: 1 };
        passes.push(pass);
        add({ customerId: input.customerId, unitType: 'sessions', passId: pass.id, label: 'payment', signedDelta: input.sessions, memo: null });
        return { ...pass, remainingSessions: sum(input.customerId, pass.id) };
      });
    },
  };
}

const WalletApiContext = createContext<WalletApi | null>(null);
export const WalletApiProvider = WalletApiContext.Provider;

let fakeApi: WalletApi | null = null;
/** 주입한 것(테스트) → 명시적 가짜 모드면 메모리 → 아니면 실제 API(세션 쿠키로 매장이 정해진다). */
export function useWalletApi(): WalletApi {
  const injected = useContext(WalletApiContext);
  return useMemo(() => injected ?? (FAKE_API ? (fakeApi ??= createMemoryWalletApi()) : createHttpWalletApi(http)), [injected]);
}
