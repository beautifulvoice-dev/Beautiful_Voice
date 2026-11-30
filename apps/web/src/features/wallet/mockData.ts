// 가짜 모드(FAKE_API)·테스트용 합성 지갑. 고객 ID는 고객 가짜 데이터(c1·c3)와 맞춘다. 실제 개인정보 없음.
import type { MemoryWalletSeed } from './api';

export function seedWallet(): MemoryWalletSeed {
  return {
    passes: [
      { id: 'p1', customerId: 'c1', name: '윤곽관리 10회권', menuId: 'menu-1', menuName: '윤곽관리', isPrimary: true, version: 1 },
      { id: 'p2', customerId: 'c1', name: '수분진정 5회권', menuId: 'menu-2', menuName: '수분진정', isPrimary: false, version: 1 },
      { id: 'p3', customerId: 'c3', name: '등관리 3회권', menuId: null, menuName: null, isPrimary: true, version: 1 },
    ],
    entries: [
      { customerId: 'c1', unitType: 'amount', passId: null, label: 'payment', signedDelta: 320_000, memo: '선불금 충전', createdAt: '2026-11-02T05:00:00Z' },
      { customerId: 'c1', unitType: 'sessions', passId: 'p1', label: 'payment', signedDelta: 10, memo: null, createdAt: '2026-10-28T04:20:00Z' },
      { customerId: 'c1', unitType: 'sessions', passId: 'p1', label: 'deduct', signedDelta: -4, memo: null, createdAt: '2026-11-18T07:10:00Z' },
      { customerId: 'c1', unitType: 'sessions', passId: 'p2', label: 'opening_balance', signedDelta: 2, memo: null, createdAt: '2026-11-01T00:00:00Z' },
      // 음수(외상) 예시 — 빨간 경고로 보인다(§4.3-4).
      { customerId: 'c3', unitType: 'amount', passId: null, label: 'opening_balance', signedDelta: -30_000, memo: '장부 외상', createdAt: '2026-11-01T00:00:00Z' },
      { customerId: 'c3', unitType: 'sessions', passId: 'p3', label: 'deduct', signedDelta: -1, memo: null, createdAt: '2026-11-20T02:00:00Z' },
    ],
  };
}
