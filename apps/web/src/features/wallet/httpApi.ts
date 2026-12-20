// 지갑 창구의 실제 API 구현(서버 #94, wallet.openapi.yaml). 매장은 세션 쿠키로 정해진다(sessionPath).
import type {
  CustomerPass, CustomerPassPatched, CustomerWalletEntries, CustomerWalletRead, CustomerWalletSummary, DeductCancelled, DeductCancelWarning, WalletEntryPatched,
  WalletEntryRecorded, WalletReadResponse,
} from '@bv/contracts';
import { envelopeField, sessionPath, type Http } from '@/lib/http';
import type { WalletApi } from './api';

export function createHttpWalletApi(http: Http): WalletApi {
  return {
    async summary(customerId) {
      // 1단계 호환: 옛 서버는 data에 바로 지갑을 준다(wallet 없음).
      const { data } = await http.get<WalletReadResponse<CustomerWalletRead | CustomerWalletSummary>>(sessionPath('customers', customerId, 'wallet'));
      return 'wallet' in data ? data.wallet : data;
    },
    async entries(customerId, item, cursor) {
      const { data } = await http.get<WalletReadResponse<CustomerWalletEntries>>(sessionPath('customers', customerId, 'wallet', 'entries'), {
        query: { unitType: item.unitType, passId: item.unitType === 'sessions' ? item.passId : undefined, cursor: cursor ?? null, limit: 20 },
      });
      return { items: data.walletEntries, nextCursor: data.nextCursor };
    },
    record(input, { idempotencyKey }) {
      return http.send<WalletEntryRecorded>('POST', sessionPath('wallet-entries'), { envelope: envelopeField('walletEntry'), body: input, idempotencyKey });
    },
    issuePass(input, { idempotencyKey }) {
      return http.send<CustomerPass>('POST', sessionPath('passes'), { envelope: envelopeField('pass'), body: input, idempotencyKey });
    },
    cancelDeduct({ id, version }, { idempotencyKey }) {
      // 공통 응답이면 data = { walletEntry, warnings } → 일반 JSON과 같은 평평한 모양으로 맞춘다.
      const envelope = (data: unknown) => ({
        ...(envelopeField('walletEntry')(data) as WalletEntryRecorded),
        warnings: (data as { warnings?: DeductCancelWarning[] }).warnings ?? [],
      });
      return http.send<DeductCancelled>('POST', sessionPath('wallet-entries', id, 'cancellations'), { envelope, body: { version }, idempotencyKey });
    },
    async patchEntry(customerId, entryId, patch, { idempotencyKey }) {
      // 고객 아래 지갑 주소는 조회처럼 늘 공통 응답이다.
      const { data } = await http.send<WalletReadResponse<WalletEntryPatched>>(
        'PATCH', sessionPath('customers', customerId, 'wallet', 'entries', entryId), { body: patch, idempotencyKey });
      return data;
    },
    async patchPass(customerId, passId, patch, { idempotencyKey }) {
      // 고객 아래 지갑 주소라 늘 공통 응답이다(data.pass).
      const { data } = await http.send<WalletReadResponse<CustomerPassPatched>>(
        'PATCH', sessionPath('customers', customerId, 'wallet', 'passes', passId), { body: patch, idempotencyKey });
      return data.pass;
    },
  };
}
