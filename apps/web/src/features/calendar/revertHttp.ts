// 24시간 되돌리기 창구의 실제 API 구현(계약 crm.openapi.yaml): 목록 GET /api/appointments?revertible=true,
// 되돌리기 PATCH /api/appointments/{id} { version, status: 'voided' }. 매장은 세션 쿠키로 정해진다.
import type { BookingWarning, RevertibleAppointmentListResponse, UndoBlockedDetails } from '@bv/contracts';
import { HttpError, NetworkError, sessionPath, type Http } from '@/lib/http';
import type { RevertApi, RevertReject } from './revert';

const BLOCKED: readonly unknown[] = ['NOT_REVERTIBLE', 'TARGET_CHANGED', 'EXPIRED'] satisfies UndoBlockedDetails['reason'][];

/** 서버 거절 → 화면이 아는 사유. 응답을 못 받았거나 5xx면 결과를 모른다(UNKNOWN) — 같은 키로 다시 보낸다. */
function toReject(err: unknown): RevertReject {
  if (err instanceof NetworkError || (err instanceof HttpError && err.status >= 500)) return 'UNKNOWN';
  if (!(err instanceof HttpError)) return 'FAILED';
  if (err.code === 'UNDO_BLOCKED' && BLOCKED.includes(err.details.reason)) return err.details.reason as RevertReject;
  if (err.code === 'VERSION_CONFLICT' || err.code === 'NO_CHANGE') return err.code;
  if (err.status === 404) return 'NOT_FOUND';
  if (err.status === 401) return 'UNAUTHENTICATED';
  // 서버가 되돌리기를 열기 전에는 status voided가 422 VALIDATION_FAILED(status INVALID_STATUS)다 — 그때도 여기로 온다.
  return 'FAILED';
}

export function createHttpRevert(http: Http): RevertApi {
  return {
    async listRevertible(cursor) {
      // 예약 목록은 서버가 늘 공통 응답으로 감싸 보낸다(캘린더 기간 조회와 같다) — data를 직접 읽는다.
      const { data } = await http.get<RevertibleAppointmentListResponse>(sessionPath('appointments'), {
        query: { revertible: true, cursor: cursor ?? null, limit: 100 },
      });
      return { items: data.appointments, nextCursor: data.nextCursor };
    },
    async revert(id, version, idempotencyKey) {
      try {
        // 공통 응답이면 data({ appointment, warnings }), 옛 JSON이면 예약 + warnings — 어느 쪽이든 warnings만 읽는다.
        const saved = await http.send<{ warnings?: BookingWarning[] } | null>('PATCH', sessionPath('appointments', id), {
          envelope: true, body: { version, status: 'voided' }, idempotencyKey,
        });
        return { ok: true, warnings: saved?.warnings ?? [] };
      } catch (err) {
        return { ok: false, reason: toReject(err) };
      }
    },
  };
}
