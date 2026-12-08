// 카드 수락으로 등록된 예약의 24시간 되돌리기 창구(D-118·M6-R25, 설계 24 §8). 화면(홈 띠·/home/recent)은 RevertApi만 안다.
// 판정(24시간·등록 뒤 바뀜·한 번만)은 서버가 한다. 웹은 기한이 지난 줄의 버튼만 숨긴다.
import type { Appointment, AppointmentSaved, BookingWarning, RevertibleAppointment, RevertibleAppointmentListResponse, UndoBlockedDetails } from '@bv/contracts';
import { FAKE_API } from '@/lib/apiMode';
import { HttpError, isRecord, NetworkError, sessionPath, type Http } from '@/lib/http';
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
  CANCEL_SMS_CARD_CREATED: '손님은 확정 문자를 이미 받았어요. 취소 문자를 보낼지 홈 카드에서 골라 주세요.',
  CONFIRMATION_ALREADY_SENT: '손님은 확정 문자를 이미 받았어요. 지금은 문자를 보낼 수 없어 직접 알려 주셔야 해요.',
  PRE_VISIT_ALREADY_SENT: '손님은 방문 안내 문자를 이미 받았어요. 필요하면 직접 알려 주세요.',
};

export const REVERT_REJECT_TEXT: Record<RevertReject, string> = {
  EXPIRED: '등록 후 24시간이 지나 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
  TARGET_CHANGED: '등록 뒤 손님·시간이 바뀌어 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
  NOT_REVERTIBLE: '되돌릴 수 있는 예약이 아니에요.',
  VERSION_CONFLICT: '그사이 예약이 바뀌었어요. 목록을 다시 불러왔어요.',
  NO_CHANGE: '이미 되돌린 예약이에요. 목록을 다시 불러왔어요.',
  NOT_FOUND: '예약을 찾지 못했어요. 목록을 다시 불러왔어요.',
  UNAUTHENTICATED: '로그인이 끝났어요. 다시 로그인해 주세요.',
  UNKNOWN: '결과를 확인하지 못했어요. 다시 눌러 주세요.',
  FAILED: '되돌리지 못했어요. 잠시 뒤 다시 시도해 주세요.',
};

const REASONS: readonly string[] = ['EXPIRED', 'TARGET_CHANGED', 'NOT_REVERTIBLE'] satisfies UndoBlockedDetails['reason'][];
const BY_CODE: readonly string[] = ['VERSION_CONFLICT', 'NO_CHANGE', 'NOT_FOUND'] satisfies RevertReject[];

/** 서버 거절 → 결과. 던지지 않는다 — 화면이 "되돌리는 중"에서 멈추지 않게. */
export function toRevertReject(err: unknown): RevertResult {
  const fail = (reason: RevertReject): RevertResult => ({ ok: false, reason });
  if (err instanceof NetworkError || (err instanceof HttpError && err.status >= 500)) return fail('UNKNOWN');
  if (!(err instanceof HttpError)) return fail('UNKNOWN');
  if (err.code === 'UNDO_BLOCKED' && REASONS.includes(String(err.details.reason))) return fail(err.details.reason as RevertReject);
  if (BY_CODE.includes(err.code)) return fail(err.code as RevertReject);
  if (err.status === 401) return fail('UNAUTHENTICATED');
  return fail('FAILED');
}

const toBooking = (a: RevertibleAppointment): RevertibleBooking => ({
  id: a.id, version: a.version, customerName: a.customerName, menuName: a.menuName, startAt: a.startAt, revertibleUntil: a.revertibleUntil,
});

export function createHttpRevertApi(http: Http): RevertApi {
  return {
    async listRevertible(cursor) {
      // 예약 목록은 서버가 늘 공통 응답으로 보낸다(#161) — data를 직접 읽는다.
      const { data } = await http.get<RevertibleAppointmentListResponse>(sessionPath('appointments'), { query: { revertible: true, cursor, limit: 100 } });
      return { items: data.appointments.map(toBooking), nextCursor: data.nextCursor };
    },
    async revert(id, version, idempotencyKey) {
      try {
        const saved = await http.send<{ appointment: Appointment; warnings: AppointmentSaved['warnings'] }>('PATCH', sessionPath('appointments', id), {
          envelope: (data) => {
            if (!isRecord(data) || !Array.isArray(data.warnings)) throw new Error('공통 응답 data에 warnings가 없다');
            return data;
          },
          body: { version, status: 'voided' },
          idempotencyKey,
        });
        return { ok: true, warnings: saved.warnings };
      } catch (err) {
        return toRevertReject(err);
      }
    },
  };
}

let fake: RevertApi | null = null;

/** 주입(테스트) → 가짜 모드면 메모리 → 실제 모드는 null(띠를 숨긴다). */
export function useRevertApi(injected?: RevertApi | null): RevertApi | null {
  if (injected !== undefined) return injected;
  // shortcut: 서버 PATCH voided는 확정 문자 정리(주드 S05·S06 뒤 PR 3)가 열 때까지 422다. 열리면 createHttpRevertApi(http)로 바꾼다.
  return FAKE_API ? (fake ??= createMockRevert()) : null;
}
