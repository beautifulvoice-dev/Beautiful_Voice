// 카드 수락으로 등록된 예약의 24시간 되돌리기 창구(D-118·M6-R25, 설계 24 §8). 화면(홈 띠·/home/recent)은 RevertApi만 안다.
// 판정(24시간·등록 뒤 바뀜·한 번만)은 서버가 한다. 웹은 기한이 지난 줄의 버튼만 숨긴다.
import type { BookingWarning, RevertibleAppointment, UndoBlockedDetails } from '@bv/contracts';
import { useOptionalSession } from '@/features/auth/session';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import { createHttpRevert } from './revertHttp';
import { createMockRevert } from './revertMock';

export type RevertibleBooking = Pick<RevertibleAppointment, 'id' | 'version' | 'customerName' | 'menuName' | 'startAt' | 'revertibleUntil'>;
export interface RevertPage { items: RevertibleBooking[]; nextCursor: string | null }

/** 되돌리지 못한 이유. UNKNOWN은 결과를 모름(응답 없음·5xx) — 같은 키로 다시 보내면 한 번만 처리된다. */
export type RevertReject = UndoBlockedDetails['reason'] | 'VERSION_CONFLICT' | 'NO_CHANGE' | 'NOT_FOUND' | 'UNAUTHENTICATED' | 'UNKNOWN' | 'FAILED';
export type RevertResult = { ok: true; warnings: BookingWarning[] } | { ok: false; reason: RevertReject };

export interface RevertApi {
  /** 지금 되돌릴 수 있는 예약(기한 내림차순). */
  listRevertible(cursor?: string | null): Promise<RevertPage>;
  revert(id: string, version: number, idempotencyKey: string): Promise<RevertResult>;
}

/** 되돌리기 응답 경고 → 안내 한 줄(설계 24 §5-5). */
export const REVERT_WARNING_TEXT: Partial<Record<BookingWarning['code'], string>> = {
  BOOKING_SMS_CANCELLED: '보내기 전이던 안내 문자도 취소했어요.',
  // 취소 문자 카드가 생기기 전까지: 나간 문자는 그대로 두고 새 문자는 보내지 않는다.
  BOOKING_SMS_ALREADY_SENT: '손님은 안내 문자를 이미 받았어요. 필요하면 직접 알려 주세요.',
  // 확정·사전 안내 중 한 통이라도 나갔으면 카드 한 장(D-143).
  CANCEL_SMS_CARD_CREATED: '손님은 안내 문자를 이미 받았어요. 취소 문자를 보낼지 홈 카드에서 골라 주세요.',
};

export const REVERT_REJECT_TEXT: Record<RevertReject, string> = {
  EXPIRED: '등록 후 24시간이 지나 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
  TARGET_CHANGED: '등록 뒤 손님·시각·시술·정리 시간·담당자·상태가 바뀌어 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
  NOT_REVERTIBLE: '되돌릴 수 있는 예약이 아니에요.',
  VERSION_CONFLICT: '그사이 예약이 바뀌었어요. 목록을 다시 불러왔어요.',
  NO_CHANGE: '이미 되돌린 예약이에요. 목록을 다시 불러왔어요.',
  NOT_FOUND: '예약을 찾지 못했어요. 목록을 다시 불러왔어요.',
  UNAUTHENTICATED: '로그인이 끝났어요. 다시 로그인해 주세요.',
  UNKNOWN: '결과를 확인하지 못했어요. 다시 눌러 주세요.',
  FAILED: '되돌리지 못했어요. 잠시 뒤 다시 시도해 주세요.',
};

let fake: RevertApi | null = null;
const real = createHttpRevert(http);

/** 주입(테스트) → 가짜 모드면 메모리 → 로그인한 매장의 실제 API. 세션이 없으면 null(띠를 숨긴다). */
export function useRevertApi(injected?: RevertApi | null): RevertApi | null {
  const session = useOptionalSession();
  if (injected !== undefined) return injected;
  if (FAKE_API) return (fake ??= createMockRevert());
  return session ? real : null;
}
