// 예약·문의 카드(S05)의 실제 API 구현(actions.openapi.yaml /accept·/reply·/dismiss). 매장은 세션으로 정해진다(ADR-0009).
// 오류는 서버 코드 그대로 던진다 — 홈이 404·409·422를 따로 다룬다(완료 카드 어댑터처럼 버전 충돌로 바꾸지 않는다).
import type { BookingAcceptRequest, CardVersionRequest, DismissRequest } from '@bv/contracts';
import { isRecord, sessionPath, type Http } from '@/lib/http';
import type { BookingAcceptResult, CardsApi } from './api';

/** 수락됨이 아닌 본문이면 던진다 — lib/http가 결과 모름(NetworkError)으로 바꿔 홈이 같은 키로 [다시 확인]한다. */
function accepted(data: unknown) {
  if (!isRecord(data) || data.outcome !== 'accepted' || typeof data.startAt !== 'string' || !Array.isArray(data.warnings) || !isRecord(data.confirmationSms)) {
    throw new Error('공통 응답 data가 수락 결과가 아니다');
  }
  return data;
}

export function createHttpCardsApi(http: Http): CardsApi {
  const post = <T,>(id: string, action: string, body: unknown, key: string, envelope: true | typeof accepted = true) =>
    http.send<T>('POST', sessionPath('actions', id, action), { body, envelope, idempotencyKey: key });
  return {
    accept(id, request, key) {
      const body: BookingAcceptRequest = { ...request, acceptSurface: 'web' };
      return post<BookingAcceptResult>(id, 'accept', body, key, accepted);
    },
    async complete(id, cardVersion, key) {
      const body: CardVersionRequest = { cardVersion };
      await post(id, 'reply', body, key);
    },
    async dismiss(id, cardVersion, key) {
      const body: DismissRequest = { mode: 'soft', cardVersion };
      await post(id, 'dismiss', body, key);
    },
  };
}
