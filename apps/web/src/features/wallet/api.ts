// 고객 지갑 창구(S4 서버 #94, wallet.openapi.yaml). 화면은 이 인터페이스만 안다.
// 매장은 로그인 세션으로 정해진다(ADR-0009 A단계) — 주소·본문에 매장 ID가 없다.
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import { createHttpWalletApi } from './httpApi';
import { seedWallet } from './mockData';
import type { PassSummary, WalletEntry, WalletItem, WalletSummary } from './model';

export interface WalletApi {
  summary(customerId: string): Promise<WalletSummary>;
  /** 한 항목의 거래, 최신순. nextCursor가 있으면 더 보기. */
  entries(customerId: string, item: WalletItem, cursor?: string | null): Promise<{ items: WalletEntry[]; nextCursor: string | null }>;
}

export interface MemoryWalletSeed {
  passes: (Omit<PassSummary, 'remainingSessions'> & { customerId: string })[];
  entries: Omit<WalletEntry, 'id' | 'appointmentId' | 'cycleSeq' | 'version' | 'updatedAt'>[];
}

const PAGE = 20;

/** 서버 전 가짜 저장소. 잔액은 서버처럼 거래 합계로 계산하고, 음수도 그대로 둔다. */
export function createMemoryWalletApi(seed: MemoryWalletSeed = seedWallet()): WalletApi {
  const passes = seed.passes.map((p) => ({ ...p }));
  const entries: WalletEntry[] = seed.entries.map((e, i) => ({ ...e, id: `w${i + 1}`, appointmentId: null, cycleSeq: null, version: 1, updatedAt: e.createdAt }));
  const sum = (customerId: string, passId: string | null) =>
    entries.filter((e) => e.customerId === customerId && e.passId === passId).reduce((t, e) => t + e.signedDelta, 0);

  return {
    async summary(customerId) {
      // 서버와 같은 순서: 대표 먼저, 그다음 발급순.
      const mine = passes.filter((p) => p.customerId === customerId).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
      const shown = mine.map((p): PassSummary => ({
        id: p.id, name: p.name, menuId: p.menuId, menuName: p.menuName, isPrimary: p.isPrimary, version: p.version, remainingSessions: sum(customerId, p.id),
      }));
      return { customerId, prepaidBalance: sum(customerId, null), passes: shown };
    },
    async entries(customerId, item, cursor) {
      const passId = item.unitType === 'sessions' ? item.passId : null;
      const all = entries.filter((e) => e.customerId === customerId && e.passId === passId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      const from = cursor ? Number(cursor) : 0;
      const next = from + PAGE < all.length ? String(from + PAGE) : null;
      return { items: all.slice(from, from + PAGE).map((e) => ({ ...e })), nextCursor: next };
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
