// 지갑 창구의 실제 API 구현(서버 #94, wallet.openapi.yaml). 매장은 세션 쿠키로 정해진다(sessionPath).
import type { Page, WalletSummary } from '@bv/contracts';
import { sessionPath, type Http } from '@/lib/http';
import type { WalletApi } from './api';
import type { WalletEntry } from './model';

export function createHttpWalletApi(http: Http): WalletApi {
  return {
    summary(customerId) {
      return http.get<WalletSummary>(sessionPath('wallets', customerId));
    },
    entries(customerId, item, cursor) {
      return http.get<Page<WalletEntry>>(sessionPath('wallet-entries'), {
        query: { customerId, unitType: item.unitType, passId: item.unitType === 'sessions' ? item.passId : undefined, cursor: cursor ?? null, limit: 20 },
      });
    },
  };
}
