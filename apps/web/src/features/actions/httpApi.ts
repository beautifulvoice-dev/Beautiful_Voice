// 완료 카드(S6)의 실제 API 구현(서버 #121, actions.openapi.yaml). 카드 경로는 세션으로 매장이 정해진다(ADR-0009).
// 화면은 HttpError의 VERSION_CONFLICT·COMPLETION_PREVIEW_REQUIRED만 구분하므로 서버 코드를 그 둘에 맞춘다.
import type { ActionCard, ActionListData, CompletionPreview, CompletionResolveResult, DismissingResult, DismissRequest, HomeCard, PendingActionPage } from '@bv/contracts';
import { createHttpCustomerApi } from '@/features/customers/httpApi';
import { createHttpWalletApi } from '@/features/wallet/httpApi';
import { HttpError, sessionPath, type Http } from '@/lib/http';
import type { ActionsApi } from './api';

/** 서버 최대 쪽 크기(MAX_LIMIT). */
const PAGE = 100;

/**
 * 카드가 이미 처리됐거나(INVALID_TRANSITION) 사라졌으면(404) 화면에는 "그사이 바뀜"과 같다 — 목록을 다시 불러온다.
 * ASSUMPTION: 문구를 따로 두지 않고 버전 충돌 문구로 보인다. 422 등 나머지는 그대로 둔다(화면은 일반 실패 문구).
 */
function toScreenError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  if (err.code === 'INVALID_TRANSITION' || err.status === 404) return new HttpError(409, 'VERSION_CONFLICT', { reason: err.code });
  return err;
}

/**
 * 공통 응답 목록 data({ actions, nextCursor })를 화면이 아는 페이지로 푼다. 모양이 다르면 던진다 —
 * lib/http가 연결 실패(NetworkError)로 바꿔 화면은 기존 카드를 두고 같은 커서로 "다시 시도"한다(#165).
 */
function actionPage(data: unknown): PendingActionPage {
  const { actions, nextCursor } = (data ?? {}) as Partial<ActionListData<ActionCard | HomeCard>>;
  if (!Array.isArray(actions) || (nextCursor !== null && typeof nextCursor !== 'string')) throw new Error('공통 응답 data에 actions 목록이 없다');
  return { items: actions, nextCursor };
}

export function createHttpActionsApi(http: Http): ActionsApi {
  const customers = createHttpCustomerApi(http);
  const wallets = createHttpWalletApi(http);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toScreenError(e)));
  return {
    list(cursor) {
      return http.get<PendingActionPage>(sessionPath('actions'), { query: { status: 'pending', cursor, limit: PAGE }, envelope: actionPage });
    },
    preview(id, request) {
      return mapped(http.send<CompletionPreview>('POST', sessionPath('actions', id, 'preview'), { body: request, envelope: true }));
    },
    resolve(id, request, key) {
      return mapped(http.send<CompletionResolveResult>('POST', sessionPath('actions', id, 'resolve'), { body: request, envelope: true, idempotencyKey: key }));
    },
    fillIn(id, request, key) {
      return mapped(http.send<CompletionResolveResult>('POST', sessionPath('actions', id, 'resolve'), { body: request, envelope: true, idempotencyKey: key }));
    },
    async dismiss(id, cardVersion, key) {
      const body: DismissRequest = { mode: 'soft', cardVersion };
      await mapped(http.send<DismissingResult>('POST', sessionPath('actions', id, 'dismiss'), { body, envelope: true, idempotencyKey: key }));
    },
    async phone(card) {
      return (await customers.get(card.customerId))?.phone ?? null;
    },
    wallet: wallets.summary,
    async mergeTargetVersion(card) {
      const targetId = card.conflictingCustomer?.id;
      if (!targetId) throw new HttpError(409, 'INVALID_TRANSITION');
      const target = await customers.get(targetId);
      if (!target?.version) throw new HttpError(404, 'NOT_FOUND');
      return target.version;
    },
    async mergeCustomers(card, customerVersion, key) {
      const targetId = card.conflictingCustomer?.id;
      if (!targetId) throw new HttpError(409, 'INVALID_TRANSITION');
      // 여기서 다시 읽지 않는다 — 다시 보낼 때 version이 바뀌면 같은 키·다른 본문(422)이 된다. 카드 뒤 변경은 서버가 카드 시각으로 본다(TARGET_CHANGED).
      await customers.merge(targetId, {
        fromCustomerId: card.customerId, fromCustomerVersion: card.customerVersion, customerVersion, actionCardId: card.id,
      }, { idempotencyKey: key });
    },
  };
}
