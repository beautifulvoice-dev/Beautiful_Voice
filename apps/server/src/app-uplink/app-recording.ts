import type { AppRecordingMeta, AppRecordingResponse } from '@bv/contracts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { type RecordingStore, RecordingStoreUnavailable } from './recording-store';

// 같은 통화에 녹음 붙이기(#297 가6, app-uplink.openapi.yaml). 통화 줄(channel 'call')의 file_key를 한 번만 채운다(049·056 트리거).
// 통화 줄이 없으면 404 CALL_NOT_FOUND — 앱은 통화를 먼저 올린다. 말소된 통화면 erased, 이미 녹음이 있으면 duplicate.

export const MAX_RECORDING_BYTES = 52_428_800;
const MAX_DURATION_MS = 24 * 60 * 60_000;
const MIME = /^audio\/[a-z0-9.+-]{1,40}$/;

type FieldError = { field: string; code: string };
export interface UploadedAudio { buffer: Buffer; size: number }

export function parseRecording(meta: unknown, audio: UploadedAudio | undefined): AppRecordingMeta {
  const errors: FieldError[] = [];
  let value: unknown;
  try {
    value = typeof meta === 'string' ? JSON.parse(meta) : undefined;
  } catch {
    value = undefined;
  }
  const m = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const keys = ['clientContactId', 'fileSha256', 'mimeType', 'durationMs'];
  if (value === undefined || Object.keys(m).some((k) => !keys.includes(k))) errors.push({ field: 'meta', code: 'INVALID' });
  if (typeof m.clientContactId !== 'string' || m.clientContactId.length < 1 || m.clientContactId.length > 128) {
    errors.push({ field: 'meta.clientContactId', code: 'INVALID' });
  }
  if (typeof m.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.fileSha256)) errors.push({ field: 'meta.fileSha256', code: 'INVALID' });
  if (typeof m.mimeType !== 'string' || !MIME.test(m.mimeType)) errors.push({ field: 'meta.mimeType', code: 'INVALID' });
  const d = m.durationMs;
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > MAX_DURATION_MS) errors.push({ field: 'meta.durationMs', code: 'INVALID' });
  if (!audio || audio.size === 0) errors.push({ field: 'audio', code: 'REQUIRED' });
  if (errors.length > 0) throw new ApiError(422, 'VALIDATION_FAILED', '올린 녹음의 모양을 확인해 주세요.', { fields: errors });
  if (createHash('sha256').update(audio!.buffer).digest('hex') !== m.fileSha256) {
    throw new ApiError(422, 'FILE_HASH_MISMATCH', '녹음 파일이 중간에 바뀌었어요. 다시 올려 주세요.');
  }
  return m as unknown as AppRecordingMeta;
}

/** 통화 줄을 잠그고, 비어 있으면 저장소에 쓴 뒤 키를 채운다. 저장소 실패는 503이고 DB는 되돌려진다. */
export async function attachRecording(
  client: PoolClient, store: RecordingStore, shopId: string, meta: AppRecordingMeta, audio: Buffer,
): Promise<AppRecordingResponse> {
  const { rows: [call] } = await client.query<{ id: string; erased: boolean; has_file: boolean }>(`
    SELECT id, erased_at IS NOT NULL AS erased, file_key IS NOT NULL AS has_file
      FROM crm.inbound_contact
     WHERE shop_id = $1 AND client_contact_id = $2 AND channel = 'call'
     FOR UPDATE`, [shopId, meta.clientContactId]);
  if (!call) throw new ApiError(404, 'CALL_NOT_FOUND', '통화를 먼저 올려 주세요.');
  if (call.erased) return { result: 'erased', contactId: null };
  if (call.has_file) return { result: 'duplicate', contactId: call.id };
  const key = `recordings/${shopId}/${call.id}/${meta.fileSha256}`;
  try {
    await store.put(key, audio, meta.mimeType, meta.fileSha256);
  } catch (error) {
    if (error instanceof RecordingStoreUnavailable) {
      throw new ApiError(503, 'RECORDING_STORAGE_UNAVAILABLE', '녹음을 지금 받을 수 없어요. 잠시 뒤 다시 올려 주세요.');
    }
    throw new ApiError(503, 'RECORDING_STORAGE_FAILED', '녹음을 저장하지 못했어요. 잠시 뒤 다시 올려 주세요.');
  }
  await client.query('UPDATE crm.inbound_contact SET file_key = $3 WHERE shop_id = $1 AND id = $2', [shopId, call.id, key]);
  return { result: 'accepted', contactId: call.id };
}
