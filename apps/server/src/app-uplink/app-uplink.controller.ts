import type { AppCallResponse, AppContactsResponse } from '@bv/contracts';
import { Body, Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { AppSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { parseCall, parseContacts, saveCall, saveContacts, shopDedupeKey } from './app-uplink';

type Request = OwnerSessionRequest & WriteRequest;

/**
 * 앱 수집 올리기(#297 가4·가5, app-uplink.openapi.yaml). 매장은 앱 Bearer가 정한다(ADR-0009).
 * 앱(v2.6.2)은 맨몸 JSON을 읽으므로 기본은 맨몸, Accept로 공통 응답을 고른다(api-rules R4 전환 경로).
 * 받기만 한다 — 카드 판정(나1)은 따로 집고, 이 주소는 손님에게 아무것도 보내지 않는다.
 */
@Controller('api/app')
@UseGuards(AppSessionGuard)
export class AppUplinkController {
  constructor(private readonly database: DatabaseService) {}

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
}
