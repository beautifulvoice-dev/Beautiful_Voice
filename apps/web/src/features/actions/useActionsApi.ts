// 완료 카드 창구 고르기(설계 05 D2): 주입한 것(테스트) → 명시적 가짜 모드면 메모리 → 아니면 로그인한 매장의 실제 API.
import { useMemo } from 'react';
import { useOptionalSession } from '@/features/auth/session';
import { fakeCards } from '@/features/cards/useCardsApi';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import type { ActionsApi } from './api';
import { createHttpActionsApi } from './httpApi';
import { createMockActions } from './mockApi';

let fakeApi: ActionsApi | null = null;

export function useActionsApi(injected?: ActionsApi): ActionsApi {
  const shopId = useOptionalSession()?.shopId;
  return useMemo(() => {
    if (injected) return injected;
    if (FAKE_API) return (fakeApi ??= createMockActions(() => fakeCards().pending()));
    if (!shopId) throw new Error('useActionsApi는 RequireSession 안에서만 쓴다');
    return createHttpActionsApi(http);
  }, [injected, shopId]);
}
