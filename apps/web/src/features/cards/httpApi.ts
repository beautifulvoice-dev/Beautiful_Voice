// 예약·문의 카드(S05)의 실제 API 구현(actions.openapi.yaml /preview·/accept·/reply·/dismiss). 매장은 세션으로 정해진다(ADR-0009).
// 오류는 서버 코드 그대로 던진다 — 홈이 404·409·422를 따로 다룬다(완료 카드 어댑터처럼 버전 충돌로 바꾸지 않는다).
import type { BookingAcceptRequest, CardEvidence, CardVersionRequest, DismissRequest, NaverFollowUpAccepted, RevertSmsAccepted } from '@bv/contracts';
import { createHttpCalendarApi } from '@/features/calendar/httpApi';
import { isRecord, listOf, sessionPath, type Http } from '@/lib/http';
import type { CancelSmsResult, CardAcceptResult, CardPreview, CardsApi } from './api';

/** 수락됨이 아닌 본문이면 던진다 — lib/http가 결과 모름(NetworkError)으로 바꿔 홈이 같은 키로 [다시 확인]한다. */
function accepted(data: unknown) {
  if (isRecord(data) && data.outcome === 'accepted' && isRecord(data.confirmationSms)) {
    if (data.kind === 'booking_cancel' || data.kind === 'booking_revert_sms' || data.kind === 'follow_up') return data;
    if (typeof data.startAt === 'string' && Array.isArray(data.warnings) &&
      (data.kind === 'booking_registration' || (data.kind === 'booking_change' && typeof data.previousStartAt === 'string'))) return data;
  }
  throw new Error('공통 응답 data가 수락 결과가 아니다');
}

function previewed(data: unknown) {
  if (isRecord(data) && isRecord(data.confirmationSms)) {
    if (data.kind === 'booking_registration' && Array.isArray(data.blanks) && Array.isArray(data.warnings)) return data;
    if (isRecord(data.target) && (data.kind === 'booking_cancel' ||
      (data.kind === 'booking_change' && typeof data.startAt === 'string' && Array.isArray(data.warnings)))) return data;
  }
  throw new Error('공통 응답 data가 수락 미리 보기가 아니다');
}

export function createHttpCardsApi(http: Http): CardsApi {
  const post = <T,>(id: string, action: string, body: unknown, key: string, envelope: true | typeof accepted = true) =>
    http.send<T>('POST', sessionPath('actions', id, action), { body, envelope, idempotencyKey: key });
  return {
    // 읽기 전용이라 Idempotency-Key 없이 보낸다(계약 preview).
    preview: (id, request) => http.send<CardPreview>('POST', sessionPath('actions', id, 'preview'), { body: request, envelope: previewed }),
    evidence: async (id) => (await http.get<{ items: CardEvidence[] }>(sessionPath('actions', id, 'evidence'), { envelope: listOf('evidence') })).items,
    menus: () => createHttpCalendarApi(http).menus(),
    accept(id, request, key) {
      const body: BookingAcceptRequest = { ...request, acceptSurface: 'web' };
      return post<CardAcceptResult>(id, 'accept', body, key, accepted);
    },
    async complete(id, cardVersion, key) {
      const body: CardVersionRequest = { cardVersion };
      await post(id, 'reply', body, key);
    },
    async dismiss(id, cardVersion, key, reason) {
      const body: DismissRequest = { mode: 'soft', cardVersion, ...(reason && { reason }) };
      await post(id, 'dismiss', body, key);
    },
    resolveCancelSms: smsOnly,
    // 네이버 후속 조치 [네이버에서 확정했어요]도 같은 모양(D-186).
    confirmNaverFollowUp: smsOnly,
  };

  // 취소 문자 카드도 /accept(D-143). 고칠 칸이 없어 changes는 비운다. 못 보내도 수락이고 이유는 confirmationSms.reason.
  async function smsOnly(id: string, cardVersion: number, key: string): Promise<CancelSmsResult> {
    const body: BookingAcceptRequest = { cardVersion, changes: {}, acceptSurface: 'web' };
    const { confirmationSms: sms } = await post<RevertSmsAccepted | NaverFollowUpAccepted>(id, 'accept', body, key, accepted);
    return sms.willSend ? { outcome: 'queued', scheduledFor: sms.scheduledAt } : { outcome: 'skipped', reason: sms.reason ?? 'turned_off' };
  }
}
