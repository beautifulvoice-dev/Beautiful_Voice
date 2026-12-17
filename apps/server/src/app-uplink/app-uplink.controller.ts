import type { AppCallResponse, AppContactsResponse, AppHeartbeatResponse, AppPolicy, AppRecordingResponse } from '@bv/contracts';
import {
  Body, type CallHandler, Controller, type ExecutionContext, Get, Header, HttpCode, HttpException, Inject, Injectable, type NestInterceptor,
  Post, Req, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { catchError, throwError } from 'rxjs';
import { ApiError } from '../common/api-error';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { AppSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { appPolicy, saveDiagnostics, saveHeartbeat } from './app-device';
import { attachRecording, MAX_RECORDING_BYTES, parseRecording, type UploadedAudio } from './app-recording';
import { parseCall, parseContacts, saveCall, saveContacts, shopDedupeKey } from './app-uplink';
import { RECORDING_STORE, type RecordingStore } from './recording-store';

type Request = OwnerSessionRequest & WriteRequest & { body?: Record<string, unknown> };

/** multer가 거절한 녹음(50MB 넘음·칸 넘침)을 계약 코드로. 깨진 multipart는 그대로 400. */
@Injectable()
class RecordingLimitErrors implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(catchError((error: unknown) => throwError(() => {
      if (!(error instanceof HttpException)) return error;
      if (error.getStatus() === 413) return new ApiError(413, 'PAYLOAD_TOO_LARGE', '녹음은 50MB까지 올릴 수 있어요.', { maxBytes: MAX_RECORDING_BYTES });
      return /unexpected/iu.test(error.message) ? new ApiError(422, 'VALIDATION_FAILED', '올린 녹음의 모양을 확인해 주세요.', { fields: [{ field: 'audio', code: 'INVALID' }] }) : error;
    })));
  }
}

/**
 * 앱 수집 올리기와 기기 상태(#297 가4·가5·가7·가8·가9, app-uplink.openapi.yaml). 매장은 앱 Bearer가 정한다(ADR-0009).
 * 앱(v2.6.2)은 맨몸 JSON을 읽으므로 기본은 맨몸, Accept로 공통 응답을 고른다(api-rules R4 전환 경로).
 * 받기만 한다 — 카드 판정(나1)은 따로 집고, 이 주소는 손님에게 아무것도 보내지 않는다.
 */
@Controller('api/app')
@UseGuards(AppSessionGuard)
export class AppUplinkController {
  constructor(private readonly database: DatabaseService, @Inject(RECORDING_STORE) private readonly recordings: RecordingStore) {}

  /** 늘 200(건마다 결과). 모양 검사(422)는 멱등 키를 잡기 전에 한다 — 틀린 요청이 키를 차지하지 않는다. */
  @Post('contacts')
  @JsonRepresentation(({ results }: AppContactsResponse) => ({ contacts: results }))
  contacts(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: WriteResponse) {
    const rows = parseContacts(body, Date.now());
    const { shopId, sessionId } = request.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => saveContacts(client, shopId, sessionId ?? null, rows, shopDedupeKey(shopId)));
  }

  /** 새로 받으면 201, 이미 받음·말소·거절은 200. */
  @Post('calls')
  @JsonRepresentation((call: AppCallResponse) => ({ call }))
  calls(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: WriteResponse) {
    const row = parseCall(body, Date.now());
    const { shopId, sessionId } = request.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, (result: AppCallResponse) => (result.result === 'accepted' ? 201 : 200),
      (client) => saveCall(client, shopId, sessionId ?? null, row));
  }
  /**
   * 같은 통화에 녹음 붙이기(multipart: meta JSON + audio). 새로 붙이면 201, 말소·이미 있음은 200, 통화 줄이 없으면 404.
   * 파일은 메모리에서만 다루고 저장소(비공개 S3)에 쓴 뒤 버린다. 멱등 지문은 meta(파일 해시 포함)로 잡힌다.
   */
  @Post('calls/recordings')
  @UseInterceptors(RecordingLimitErrors, FileInterceptor('audio', { limits: { fileSize: MAX_RECORDING_BYTES, files: 1, fields: 1 } }))
  @JsonRepresentation((recording: AppRecordingResponse) => ({ recording }))
  recording(@Req() request: Request, @UploadedFile() audio: UploadedAudio | undefined, @Res({ passthrough: true }) response: WriteResponse) {
    const meta = parseRecording(request.body?.meta, audio);
    const { shopId } = request.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, (r: AppRecordingResponse) => (r.result === 'accepted' ? 201 : 200),
      (client) => attachRecording(client, this.recordings, shopId, meta, audio!.buffer));
  }

  /** 기기 줄의 생존 신호를 바꾸고 대기 카드 수·지시를 돌려준다. 기기 줄이 없으면 404 APP_DEVICE_NOT_FOUND(다시 연결). */
  @Post('heartbeat')
  @JsonRepresentation((heartbeat: AppHeartbeatResponse) => ({ heartbeat }))
  heartbeat(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: WriteResponse) {
    const { shopId, sessionId } = request.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => saveHeartbeat(client, shopId, sessionId ?? null, body, appPolicy(shopId)));
  }

  /** 그날 칸에 증분을 더한다. 본문 없는 204. 같은 키 재전송은 처음 결과(204)를 돌려주고 다시 더하지 않는다. */
  @Post('diagnostics')
  @JsonRepresentation()
  async diagnostics(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: WriteResponse) {
    const { shopId, sessionId } = request.ownerSession;
    await idempotentWrite(this.database, shopId, request, response, 204,
      async (client) => { await saveDiagnostics(client, shopId, sessionId ?? null, body); return null; });
  }

  /** 서버 설정에서 읽기만 한다(DB 칸 없음). */
  @Get('policy')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation((policy: AppPolicy) => ({ policy }))
  policy(@Req() request: Request): AppPolicy {
    return appPolicy(request.ownerSession.shopId);
  }
}
