import type { LedgerExtractEnvelope, LedgerExtractResponse, TallyRule } from '@bv/contracts';
import {
  type CallHandler, Controller, type ExecutionContext, Header, HttpCode, HttpException, Inject, Injectable, Logger, type NestInterceptor,
  Post, Req, Res, UploadedFiles, UseFilters, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import { catchError, throwError } from 'rxjs';
import { ApiError } from '../common/api-error';
import { EnvelopeExceptionFilter } from '../common/api-exception.filter';
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_REPLAYED_HEADER, parseIdempotencyKey } from '../common/idempotency';
import type { WriteResponse } from '../common/idempotent-write';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { LEDGER_READER, type LedgerPhoto, type LedgerReader, ReaderUnavailable } from './ledger-reader';
import { toLedgerRows } from './ledger-rules';

// 종이 장부 사진 판독(ledger-import.openapi.yaml, v2.6.2 웹 W10 · AC-WEB-64·67). 매장은 세션에서만 정한다(ADR-0009).
// 사진은 메모리(multer 기본 저장)에서만 다루고 판독 응답 뒤 버린다 — 디스크·DB에 쓰지 않는다. 기록에는 장 수·줄 수만.
// 판독만으로는 고객이 생기지 않는다(DB를 쓰지 않는다). 웹이 고친 표를 고객 장부 가져오기로 넣는다.

export const MAX_PHOTOS = 20;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** ASSUMPTION: 한 요청의 사진 합계 한도. 20장×10MB가 한꺼번에 메모리에 오르면 작은 서버가 위험해 60MB로 묶는다. */
export const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const TALLY_RULES: readonly TallyRule[] = ['strokes_used', 'paren_remaining', 'paren_used', 'strike_last_remaining'];
/** ASSUMPTION: 한 번에 모델에 보내는 사진 수(공급자 한도·응답 시간 사이). */
const CONCURRENCY = 5;
/**
 * ASSUMPTION: 같은 키 재전송을 받아 주는 시간. DB에 두지 않으려고(응답에 이름·번호가 있다) 이 프로세스 메모리에만 둔다.
 * 서버 한 대 배포(ADR-0007) 기준이다 — 여러 대이거나 재시작하면 같은 키로 모델을 다시 부를 수 있다(결과는 같고 돈만 더 든다).
 */
const REPLAY_MS = 10 * 60_000;

interface UploadedPhoto { buffer: Buffer; mimetype: string; size: number }
type ExtractRequest = OwnerSessionRequest & { headers: Record<string, string | string[] | undefined>; body?: Record<string, unknown> };

const photoInvalid = (reason: 'NONE' | 'TOO_MANY' | 'TOO_LARGE' | 'TYPE', photoIndex?: number) =>
  new ApiError(422, 'PHOTO_INVALID', '사진은 jpg·png로 1~20장, 한 장 10MB·합쳐 60MB까지 올릴 수 있어요.', photoIndex === undefined ? { reason } : { reason, photoIndex });

/** multer가 거절한 업로드(너무 큼·장 수 넘침)를 계약의 422 PHOTO_INVALID로. 깨진 multipart는 그대로 400. */
@Injectable()
class PhotoLimitErrors implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(catchError((error: unknown) => throwError(() => {
      if (!(error instanceof HttpException)) return error;
      if (error.getStatus() === 413) return photoInvalid('TOO_LARGE');
      return /unexpected/iu.test(error.message) ? photoInvalid('TOO_MANY') : error;
    })));
  }
}

/** 파일 앞 바이트로 형식을 본다(브라우저가 붙인 이름·형식만 믿지 않는다). */
function photoOf(file: UploadedPhoto, index: number): LedgerPhoto {
  const b = file.buffer;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { data: b, mime: 'image/jpeg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { data: b, mime: 'image/png' };
  throw photoInvalid('TYPE', index);
}

@Controller('api/ledger-imports')
@UseGuards(OwnerSessionGuard)
@UseFilters(EnvelopeExceptionFilter)
export class LedgerImportController {
  private readonly logger = new Logger('LedgerImport');
  /** (매장, 키) → 지문·결과. 다른 매장의 같은 키와 섞이지 않는다. */
  private readonly replays = new Map<string, { fingerprint: string; at: number; result: Promise<LedgerExtractResponse> }>();

  constructor(@Inject(LEDGER_READER) private readonly reader: LedgerReader) {}

  @Post('extract')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(PhotoLimitErrors, FilesInterceptor('photos', MAX_PHOTOS, { limits: { fileSize: MAX_PHOTO_BYTES, fields: 5 } }))
  async extract(
    @Req() request: ExtractRequest, @UploadedFiles() files: UploadedPhoto[] | undefined, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<LedgerExtractEnvelope> {
    const key = parseIdempotencyKey(request.headers[IDEMPOTENCY_KEY_HEADER]);
    if (key === null) throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    const body = request.body ?? {};
    if (body.pledge !== 'agreed') throw new ApiError(422, 'PLEDGE_REQUIRED', '사진을 올리기 전에 서약에 표시해 주세요.');
    const rule = body.tallyRule as TallyRule;
    if (!TALLY_RULES.includes(rule)) throw new ApiError(422, 'VALIDATION_FAILED', '입력값을 확인해 주세요.', { fields: [{ field: 'tallyRule', code: 'INVALID' }] });
    if (!files?.length) throw photoInvalid('NONE');
    if (files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES) throw photoInvalid('TOO_LARGE');
    const photos = files.map(photoOf);

    const { shopId } = request.ownerSession;
    const fingerprint = photos.reduce((hash, p) => hash.update(createHash('sha256').update(p.data).digest()), createHash('sha256').update(rule)).digest('hex');
    const slot = `${shopId}:${key}`;
    const now = Date.now();
    for (const [k, v] of this.replays) if (now - v.at > REPLAY_MS) this.replays.delete(k);
    const earlier = this.replays.get(slot);
    if (earlier && earlier.fingerprint !== fingerprint) {
      throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
    }
    if (earlier) response.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
    const result = earlier?.result ?? this.read(photos, rule);
    if (!earlier) {
      this.replays.set(slot, { fingerprint, at: now, result });
      result.catch(() => this.replays.delete(slot)); // 실패는 저장하지 않는다 → 같은 키로 다시 보낼 수 있다
    }
    return { success: true, data: { ledgerExtract: await result }, error: null };
  }

  private async read(photos: LedgerPhoto[], rule: TallyRule): Promise<LedgerExtractResponse> {
    const readings: (Awaited<ReturnType<LedgerReader['read']>>)[] = new Array(photos.length);
    let next = 0;
    let stopped = false; // 한 장이라도 모델에 닿지 못하면 요청은 503 — 남은 사진은 밖으로 보내지 않는다
    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, photos.length) }, async () => {
        while (!stopped && next < photos.length) {
          const i = next++;
          try {
            readings[i] = await this.reader.read(photos[i]!, rule);
          } catch (error) {
            stopped = true;
            throw error;
          }
        }
      }));
    } catch (error) {
      if (error instanceof ReaderUnavailable) throw new ApiError(503, 'EXTRACT_UNAVAILABLE', '지금은 사진을 읽을 수 없어요. 잠시 뒤 다시 올려 주세요.');
      throw error;
    }
    const rows = readings.flatMap((customers, i) => (customers ?? []).flatMap((c) => toLedgerRows(c, i, rule)));
    const failedPhotos = readings.flatMap((customers, i) => (customers === null ? [i] : []));
    // 기록에는 장 수·줄 수만(사진·이름·번호 없음, AC-WEB-67).
    this.logger.log(`ledger extract photos=${photos.length} rows=${rows.length} failed=${failedPhotos.length}`);
    return { rows, failedPhotos };
  }
}
