// 고객 지갑 창구(S4 서버 #94, wallet.openapi.yaml). 화면은 이 인터페이스만 안다.
// 매장은 로그인 세션으로 정해진다(ADR-0009 A단계) — 주소·본문에 매장 ID가 없다.
import type {
  CustomerPass, CustomerPassPatch, DeductCancelled, PassInput, WalletEntryInput, WalletEntryPatch, WalletEntryPatched, WalletEntryRecorded,
} from '@bv/contracts';
import { applyEntryEdit, validateEntryPatch, validatePassPatch } from '@bv/wallet';
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { http, HttpError, NetworkError } from '@/lib/http';
import { createHttpWalletApi } from './httpApi';
import { seedWallet } from './mockData';
import { DEDUCT_CANCEL_WINDOW_MS, type PassSummary, type WalletEntry, type WalletItem, type WalletProblem, type WalletSummary } from './model';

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
  /** 완료 카드 차감취소(설계 18): 같은 크기의 반대 거래 하나. version은 원래 차감 거래의 것. */
  cancelDeduct(entry: { id: string; version: number }, options: WalletWriteOptions): Promise<DeductCancelled>;
  /** 거래 고치기·지움 표시(D-138). version은 그 거래의 것. 지운 거래는 내역과 잔액에서 빠진다. */
  patchEntry(customerId: string, entryId: string, patch: WalletEntryPatch, options: WalletWriteOptions): Promise<WalletEntryPatched>;
  /**
   * 대표 횟수권 바꾸기 {version, isPrimary: true} · 횟수권 지우기 {version, active: false}. version은 그 횟수권의 것.
   * 지우기는 지움 표시하지 않은 거래가 남았으면 409 PASS_IN_USE. 다른 횟수권의 대표·version도 바뀌니 저장 뒤 요약을 다시 읽는다.
   */
  patchPass(customerId: string, passId: string, patch: CustomerPassPatch, options: WalletWriteOptions): Promise<PassSummary>;
}

/** 저장 실패 → 화면 문구. 필드 NOT_FOUND는 고르던 항목이 사라진 것이라 요약을 다시 불러온다(설계 13 §5). */
/** target: 404일 때 무엇을 못 찾았는지(조사 포함) — 거래 줄은 '거래를', 횟수권 바꾸기는 '횟수권을'. */
export function toWalletProblem(err: unknown, target: '거래를' | '횟수권을' = '거래를'): WalletProblem {
  if (err instanceof NetworkError || (err instanceof HttpError && err.status >= 500)) {
    return { message: '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.', resultUnknown: true };
  }
  if (err instanceof HttpError && err.code === 'DEDUCT_ALREADY_CANCELLED') return { message: '이미 취소된 차감이에요.', reload: true };
  if (err instanceof HttpError && err.code === 'DEDUCT_CANCEL_EXPIRED') {
    return { message: '차감 후 24시간이 지나 취소할 수 없어요. 필요하면 결제로 맞춰 주세요.', reload: true };
  }
  // 완료 카드 차감이 아니면 다시 눌러도 계속 실패한다 — 내역을 다시 읽어 버튼이 사라지게 한다.
  if (err instanceof HttpError && err.code === 'DEDUCT_NOT_CANCELLABLE') {
    return { message: '완료 카드로 한 차감만 취소할 수 있어요. 최신 내역을 다시 불러왔으니 확인해 주세요.', reload: true };
  }
  // 횟수권 지우기: 다 써서 0회여도 거래가 남아 있으면 지울 수 없다(ST-M6-28). 그사이 거래가 생긴 것일 수 있어 다시 읽는다.
  if (err instanceof HttpError && err.code === 'PASS_IN_USE') return { message: '거래가 남은 횟수권은 지울 수 없어요.', reload: true };
  if (err instanceof HttpError && err.status === 404) return { message: `${target} 찾지 못했어요. 다시 불러왔으니 확인해 주세요.`, reload: true };
  if (err instanceof HttpError && err.status === 409) {
    return { message: '그사이 다른 곳에서 지갑이 바뀌었어요. 최신 내용을 다시 불러왔으니 확인해 주세요.', reload: true };
  }
  if (err instanceof HttpError && err.code === 'VALIDATION_FAILED' && Array.isArray(err.details.fields)) {
    const fields = err.details.fields as { field: string; code: string }[];
    const has = (field: string, code?: string) => fields.some((f) => f.field === field && (!code || f.code === code));
    // 차감취소 거래와 이미 취소된 차감은 고치기·지움을 막는다(D-149).
    if (has('entryId', 'NOT_ALLOWED')) return { message: '되돌린 차감은 고칠 수 없어요.', reload: true };
    // 화면이 고르게 둔 종류를 서버가 거절했다 — 그사이 거래가 달라진 것이라 다시 시도해도 계속 실패한다.
    if (has('label', 'NOT_ALLOWED')) return { message: '이 거래는 종류를 바꿀 수 없어요. 최신 내역을 다시 불러왔으니 확인해 주세요.', reload: true };
    if (has('passId', 'NOT_FOUND')) return { message: '횟수권을 찾지 못했어요. 다시 골라 주세요.', reload: true };
    if (has('menuId', 'NOT_FOUND')) return { message: '메뉴를 찾지 못했어요. 다시 골라 주세요.' };
    if (has('customerId', 'NOT_FOUND')) return { message: '고객 정보를 찾지 못했어요. 고객 목록에서 다시 열어 주세요.' };
    if (has('value') || has('sessions')) return { message: '1 이상의 숫자로 적어 주세요.' };
    if (has('name')) return { message: '횟수권 이름을 적어 주세요.' };
  }
  return { message: '저장하지 못했어요. 다시 시도해 주세요.' };
}

type StoredEntry = Omit<WalletEntry, 'cancellableUntil'> & { customerId: string };

export interface MemoryWalletSeed {
  /** active: false = 지운(숨긴) 횟수권. 생략하면 보인다. */
  passes: (Omit<PassSummary, 'remainingSessions'> & { customerId: string; active?: boolean })[];
  /** appointmentId가 있는 deduct는 완료 카드 차감으로 보고 24시간 동안 취소할 수 있다. */
  entries: (Omit<StoredEntry, 'id' | 'appointmentId' | 'cycleSeq' | 'reversesEntryId' | 'version' | 'updatedAt'> & { appointmentId?: string })[];
}

const PAGE = 20;
const invalid = (field: string, code: string) => new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field, code }] });
const isValue = (v: number) => Number.isInteger(v) && v >= 1 && v <= 2_147_483_647;

/** 서버 전 가짜 저장소. 잔액은 서버처럼 거래 합계로 계산하고, 음수도 그대로 둔다. 실패는 서버와 같은 HttpError로 낸다. */
export function createMemoryWalletApi(seed: MemoryWalletSeed = seedWallet()): WalletApi {
  const passes = seed.passes.map((p) => ({ ...p, active: p.active ?? true }));
  let n = 0;
  const entries: StoredEntry[] = seed.entries.map((e) => ({
    ...e, id: `w${++n}`, appointmentId: e.appointmentId ?? null, cycleSeq: e.appointmentId ? 1 : null, reversesEntryId: null, version: 1, updatedAt: e.createdAt,
  }));
  /** 한 번이라도 고친 거래 — 고친 차감은 차감취소가 막힌다(D-138). */
  const edited = new Set<string>();
  // 서버와 같은 규칙: 아직 취소하지도 고치지도 않은 완료 카드 차감만 createdAt + 24시간.
  const cancellableUntil = (e: StoredEntry) => (e.label === 'deduct' && e.appointmentId && !edited.has(e.id) && !entries.some((r) => r.reversesEntryId === e.id)
    ? new Date(Date.parse(e.createdAt) + DEDUCT_CANCEL_WINDOW_MS).toISOString() : null);
  const view = ({ customerId, ...entry }: StoredEntry): WalletEntry => {
    void customerId;
    return { ...entry, cancellableUntil: cancellableUntil({ customerId, ...entry }) };
  };
  const done = new Map<string, unknown>();
  const once = async <T,>(key: string, write: () => T): Promise<T> => {
    if (!done.has(key)) done.set(key, write());
    return structuredClone(done.get(key) as T);
  };
  const sum = (customerId: string, passId: string | null) =>
    entries.filter((e) => e.customerId === customerId && e.passId === passId).reduce((t, e) => t + e.signedDelta, 0);
  const add = (e: Omit<StoredEntry, 'id' | 'version' | 'createdAt' | 'updatedAt' | 'appointmentId' | 'cycleSeq' | 'reversesEntryId'>
    & Partial<Pick<StoredEntry, 'appointmentId' | 'cycleSeq' | 'reversesEntryId'>>) => {
    const at = new Date().toISOString();
    const row: StoredEntry = { appointmentId: null, cycleSeq: null, reversesEntryId: null, ...e, id: `w${++n}`, version: 1, createdAt: at, updatedAt: at };
    entries.push(row);
    return row;
  };
  return {
    async summary(customerId) {
      // 서버와 같은 순서: 대표 먼저, 그다음 발급순.
      const mine = passes.filter((p) => p.customerId === customerId && p.active).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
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
      return { items: all.slice(from, from + PAGE).map(view), nextCursor: next };
    },
    record(input, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        if (!isValue(input.value)) throw invalid('value', 'INVALID_VALUE');
        const passId = input.unitType === 'sessions' ? input.passId ?? null : null;
        if (input.unitType === 'sessions' && !passes.some((p) => p.id === passId && p.customerId === input.customerId && p.active)) throw invalid('passId', 'NOT_FOUND');
        const signedDelta = input.label === 'deduct' ? -input.value : input.value;
        const row = add({ customerId: input.customerId, unitType: input.unitType, passId, label: input.label, signedDelta, memo: input.memo ?? null });
        const after = sum(input.customerId, passId);
        return { ...row, cancellableUntil: null, prepaidBalance: passId ? null : after, remainingSessions: passId ? after : null };
      });
    },
    issuePass(input, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        if (!input.name.trim()) throw invalid('name', 'REQUIRED');
        if (!isValue(input.sessions)) throw invalid('sessions', 'INVALID_VALUE');
        if (input.isPrimary) for (const p of passes) if (p.customerId === input.customerId && p.isPrimary) Object.assign(p, { isPrimary: false, version: p.version + 1 });
        // ASSUMPTION: 가짜 모드는 메뉴 이름을 모른다(설정 가짜와 따로 산다) — 발급 당시 메뉴 이름은 비워 둔다.
        const pass = { id: `p-mem-${++n}`, customerId: input.customerId, name: input.name.trim(), menuId: input.menuId, menuName: null, isPrimary: input.isPrimary === true, version: 1, active: true };
        passes.push(pass);
        add({ customerId: input.customerId, unitType: 'sessions', passId: pass.id, label: 'payment', signedDelta: input.sessions, memo: null });
        const { active, ...shown } = pass;
        void active;
        return { ...shown, remainingSessions: sum(input.customerId, pass.id) };
      });
    },
    cancelDeduct(entry, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        const original = entries.find((e) => e.id === entry.id);
        if (!original) throw new HttpError(404, 'NOT_FOUND', {});
        if (original.label !== 'deduct' || !original.appointmentId) throw new HttpError(422, 'DEDUCT_NOT_CANCELLABLE', {});
        if (original.version !== entry.version) throw new HttpError(409, 'VERSION_CONFLICT', { currentVersion: original.version });
        const done = entries.find((e) => e.reversesEntryId === original.id);
        if (done) throw new HttpError(409, 'DEDUCT_ALREADY_CANCELLED', { cancelEntryId: done.id });
        if (edited.has(original.id)) throw new HttpError(409, 'DEDUCT_EDITED', {});
        // 서버처럼 마감 시각을 details.cancellableUntil에 담는다(위에서 취소·종류를 걸렀으니 마감은 늘 있다).
        const until = cancellableUntil(original)!;
        if (Date.now() >= Date.parse(until)) throw new HttpError(409, 'DEDUCT_CANCEL_EXPIRED', { cancellableUntil: until });
        const { customerId, unitType, passId, appointmentId, cycleSeq } = original;
        const row = add({ customerId, unitType, passId, label: 'deduct_cancel', signedDelta: -original.signedDelta, memo: null,
          appointmentId, cycleSeq, reversesEntryId: original.id });
        const after = sum(customerId, passId);
        return { ...row, cancellableUntil: null, prepaidBalance: passId ? null : after, remainingSessions: passId ? after : null, warnings: [] };
      });
    },
    patchEntry(customerId, entryId, patch, { idempotencyKey }) {
      return once(idempotencyKey, () => {
        const checked = validateEntryPatch(patch);
        if (!checked.ok) throw new HttpError(422, 'VALIDATION_FAILED', { fields: checked.errors });
        const at = entries.findIndex((e) => e.id === entryId && e.customerId === customerId);
        const row = entries[at];
        if (!row) throw new HttpError(404, 'NOT_FOUND', {});
        if (row.version !== patch.version) throw new HttpError(409, 'VERSION_CONFLICT', { currentVersion: row.version });
        if (row.label === 'deduct_cancel' || entries.some((e) => e.reversesEntryId === row.id)) throw invalid('entryId', 'NOT_ALLOWED');
        // 지운 거래는 서버에서도 다시 읽히지 않는다(내역·잔액·차감취소 모두 404) — 가짜는 그냥 뺀다.
        if (checked.value.voided) {
          entries.splice(at, 1);
          edited.add(row.id);
        } else {
          const next = applyEntryEdit(row, checked.value);
          if (!next.ok) throw new HttpError(422, 'VALIDATION_FAILED', { fields: next.errors });
          const { changed, ...values } = next.value;
          if (changed) {
            // 메모만 고친 수정은 차감취소를 막지 않는다(D-156).
            if (values.label !== row.label || values.signedDelta !== row.signedDelta) edited.add(row.id);
            Object.assign(row, values, { version: row.version + 1, updatedAt: new Date().toISOString() });
          }
        }
        // 서버처럼: 금액·횟수·종류를 고쳤거나 지운 거래만 마감이 사라진다.
        return { walletEntry: view(row), balanceAfter: sum(customerId, row.passId), warnings: [] };
      });
    },
    patchPass(customerId, passId, patch, { idempotencyKey }) {
      // 서버와 같은 순서: 404 → 422 → 409 버전 → 409 PASS_IN_USE.
      return once(idempotencyKey, () => {
        const pass = passes.find((p) => p.id === passId && p.customerId === customerId && p.active);
        if (!pass) throw new HttpError(404, 'NOT_FOUND', {});
        const checked = validatePassPatch(patch);
        if (!checked.ok) throw new HttpError(422, 'VALIDATION_FAILED', { fields: checked.errors });
        if (pass.version !== patch.version) throw new HttpError(409, 'VERSION_CONFLICT', { currentVersion: pass.version });
        const bump = (p: typeof pass, values: Partial<typeof pass>) => Object.assign(p, values, { version: p.version + 1 });
        const mine = passes.filter((p) => p.customerId === customerId && p.active && p.id !== pass.id);
        if ('isPrimary' in checked.value) {
          if (!pass.isPrimary) {
            for (const p of mine) if (p.isPrimary) bump(p, { isPrimary: false });
            bump(pass, { isPrimary: true });
          }
        } else {
          // 지운 거래는 가짜 저장소에서 빠지므로, 남은 줄이 있으면 지움 표시하지 않은 거래가 있는 것이다.
          if (entries.some((e) => e.passId === pass.id)) throw new HttpError(409, 'PASS_IN_USE', {});
          const wasPrimary = pass.isPrimary;
          bump(pass, { active: false, isPrimary: false });
          // 서버처럼 남은 것 중 먼저 발급된 것(가짜는 목록 순서)을 대표로.
          if (wasPrimary && mine[0]) bump(mine[0], { isPrimary: true });
        }
        const { customerId: _owner, active, ...shown } = pass;
        void _owner;
        void active;
        return { ...shown, remainingSessions: sum(customerId, pass.id) };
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
