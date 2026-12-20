import type { AutoAppliedPage, UndoBlocked, UndoResult } from '@bv/contracts';
import { HttpError, NetworkError, http, isRecord, listOf, sessionPath, type Http } from '@/lib/http';

const undoBlockedText: Record<UndoBlocked['details']['reason'], string> = {
  ALREADY_UNDONE: '이미 되돌렸어요.',
  NOT_REVERTIBLE: '되돌릴 수 있는 예약이 아니에요.',
  TARGET_CHANGED: '그사이 내용이 바뀌어 되돌릴 수 없어요.',
  SMS_CLAIMED: '문자가 이미 나가는 중이라 되돌릴 수 없어요.',
  EXPIRED: '24시간이 지나 되돌릴 수 없어요.',
};

export function autoAppliedUndoError(error: unknown): { text: string; retrySameKey: boolean } {
  if (error instanceof NetworkError || (error instanceof HttpError && error.status >= 500)) {
    return { text: '되돌리기 결과를 확인하지 못했어요. 다시 눌러 주세요.', retrySameKey: true };
  }
  if (error instanceof HttpError && error.code === 'UNDO_BLOCKED') {
    const reason = error.details.reason;
    if (typeof reason === 'string' && Object.hasOwn(undoBlockedText, reason)) {
      return { text: undoBlockedText[reason as keyof typeof undoBlockedText], retrySameKey: false };
    }
  }
  return { text: '예약을 되돌리지 못했어요. 목록을 다시 불러왔어요.', retrySameKey: false };
}

export function createAutoAppliedApi(client: Http) {
  return {
    async list(cursor: string | null = null) {
      const page = await client.get<AutoAppliedPage>(sessionPath('auto-applied'), {
        query: { cursor },
        envelope: (data) => ({ ...listOf('autoApplied')(data), nextCursor: (data as Record<string, unknown>).nextCursor }),
      });
      if (!Array.isArray(page?.items) || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
        throw new NetworkError();
      }
      return page;
    },
    async undo(id: string, idempotencyKey: string) {
      const result = await client.send<UndoResult>('POST', sessionPath('undo', id), { idempotencyKey, envelope: true });
      if (!isRecord(result) || result.undoId !== id || result.outcome !== 'undone' || typeof result.naverStillBooked !== 'boolean') {
        throw new NetworkError();
      }
      return result;
    },
  };
}

export const autoAppliedApi = createAutoAppliedApi(http);
