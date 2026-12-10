// 24시간 되돌리기 가짜 저장소(합성 데이터). 서버 규칙을 흉내 낸다(설계 24 §8-2):
// 기한 안만 목록에, 되돌리기는 한 번만 — 같은 키 재전송은 처음 결과, 낡은 version은 VERSION_CONFLICT, 다시 읽은 version은 NO_CHANGE.
import type { BookingWarning } from '@bv/contracts';
import type { RevertApi, RevertibleBooking, RevertResult } from './revert';

const HOUR = 3_600_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** blocked가 있으면 그 사유로 막힌다(등록 뒤 바뀐 예약 등). warnings는 되돌릴 때 돌려줄 경고. */
export type RevertSeed = RevertibleBooking & { warnings?: BookingWarning[]; blocked?: 'TARGET_CHANGED' };

export function seedRevertible(now = Date.now()): RevertSeed[] {
  const at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  return [
    { id: id(901), version: 1, customerName: '고객B', menuName: null, startAt: at(26), revertibleUntil: at(23),
      warnings: [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [id(951)] }, { code: 'CANCEL_SMS_CARD_CREATED', relatedIds: [id(961)] }] },
    { id: id(902), version: 2, customerName: '고객C', menuName: 'QA 얼굴 관리', startAt: at(50), revertibleUntil: at(5),
      warnings: [{ code: 'BOOKING_SMS_CANCELLED', relatedIds: [id(952), id(953)] }] },
  ];
}

export function createMockRevert(seed = seedRevertible(), now: () => number = Date.now, pageSize = 100): RevertApi {
  const rows = new Map(seed.map((s) => [s.id, { ...s, voided: false }]));
  const replies = new Map<string, RevertResult>();
  return {
    async listRevertible(cursor) {
      const all = [...rows.values()]
        .filter((r) => !r.voided && !r.blocked && Date.parse(r.revertibleUntil) > now())
        .sort((a, b) => b.revertibleUntil.localeCompare(a.revertibleUntil) || a.id.localeCompare(b.id));
      const from = Number(cursor ?? 0);
      const items = all.slice(from, from + pageSize).map(({ id: rowId, version, customerName, menuName, startAt, revertibleUntil }) =>
        ({ id: rowId, version, customerName, menuName, startAt, revertibleUntil }));
      return { items, nextCursor: from + pageSize < all.length ? String(from + pageSize) : null };
    },
    async revert(rowId, version, key) {
      const replay = replies.get(key);
      if (replay) return replay;
      const row = rows.get(rowId);
      const result: RevertResult = !row ? { ok: false, reason: 'NOT_FOUND' }
        : row.version !== version ? { ok: false, reason: 'VERSION_CONFLICT' }
          : row.voided ? { ok: false, reason: 'NO_CHANGE' }
            : row.blocked ? { ok: false, reason: row.blocked }
              : Date.parse(row.revertibleUntil) <= now() ? { ok: false, reason: 'EXPIRED' }
                : { ok: true, warnings: row.warnings ?? [] };
      if (result.ok && row) Object.assign(row, { voided: true, version: row.version + 1 });
      replies.set(key, result);
      return result;
    },
  };
}
