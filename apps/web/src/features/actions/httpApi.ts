// 완료 카드(S6)의 실제 API 구현(서버 #121, actions.openapi.yaml). 카드 경로는 세션으로 매장이 정해진다(ADR-0009).
// 화면은 HttpError의 VERSION_CONFLICT·COMPLETION_PREVIEW_REQUIRED만 구분하므로 서버 코드를 그 둘에 맞춘다.
import type { CompletionActionPage, CompletionPreview, CompletionResolveResult } from '@bv/contracts';
import { createHttpCustomerApi } from '@/features/customers/httpApi';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { HttpError, sessionPath, type Http } from '@/lib/http';
import type { ActionsApi } from './api';

/** 서버 최대 쪽 크기(MAX_LIMIT)와 한 번에 따라갈 쪽 수 상한. */
const PAGE = 100;
const MAX_PAGES = 10;

/**
 * 카드가 이미 처리됐거나(INVALID_TRANSITION) 사라졌으면(404) 화면에는 "그사이 바뀜"과 같다 — 목록을 다시 불러온다.
 * ASSUMPTION: 문구를 따로 두지 않고 버전 충돌 문구로 보인다. 422 등 나머지는 그대로 둔다(화면은 일반 실패 문구).
 */
function toScreenError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  if (err.code === 'INVALID_TRANSITION' || err.status === 404) return new HttpError(409, 'VERSION_CONFLICT', { reason: err.code });
  return err;
}

/** shopId는 고객 번호를 읽을 때만 쓴다 — 고객 API는 아직 매장 경로다(#42). */
export function createHttpActionsApi(http: Http, shopId: string): ActionsApi {
  const customers = createHttpCustomerApi(http, shopId);
  const wallets = createHttpWalletApi(http);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toScreenError(e)));
  return {
    async list(startCursor) {
      const items: CompletionActionPage['items'] = [];
      let cursor: string | null = startCursor ?? null;
      for (let i = 0; i < MAX_PAGES; i++) {
        const page: CompletionActionPage = await http.get(sessionPath('actions'), { query: { status: 'pending', cursor, limit: PAGE } });
        items.push(...page.items);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return { items, nextCursor: cursor };
    },
    preview(id, request) {
      return mapped(http.send<CompletionPreview>('POST', sessionPath('actions', id, 'preview'), { body: request }));
    },
    resolve(id, request, key) {
      return mapped(http.send<CompletionResolveResult>('POST', sessionPath('actions', id, 'resolve'), { body: request, idempotencyKey: key }));
    },
    fillIn(id, request, key) {
      return mapped(http.send<CompletionResolveResult>('POST', sessionPath('actions', id, 'resolve'), { body: request, idempotencyKey: key }));
    },
    async contact(card) {
      const [customer, wallet] = await Promise.all([customers.get(card.customerId), wallets.summary(card.customerId)]);
      return {
        phone: customer?.phone ?? null,
        passes: wallet.passes.map(({ id, name, remainingSessions }) => ({ id, name, remaining: remainingSessions })),
        prepaidBalance: wallet.prepaidBalance,
      };
    },
  };
}
