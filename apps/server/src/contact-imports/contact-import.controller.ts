import type { ContactImportResponse } from '@bv/contracts';
import { Body, Controller, Post, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { EnvelopeExceptionFilter } from '../common/api-exception.filter';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { ContactImportService } from './contact-import.service';

// A2 폰 연락처 가져오기 API(contact-imports.openapi.yaml). 매장은 세션(웹 쿠키·원장 앱 Bearer)에서만 정한다(ADR-0009).
// 처음부터 공통 응답만 쓰는 경로라 Accept와 상관없이 성공·실패 모두 {success, data, error}다(api-rules R4).
@Controller('api/contact-imports')
@UseGuards(OwnerSessionGuard)
@UseFilters(EnvelopeExceptionFilter)
export class ContactImportController {
  constructor(private readonly database: DatabaseService, private readonly imports: ContactImportService) {}

  /** 늘 201(새 고객이 0명이어도 줄마다 결과가 있다). 같은 키·같은 본문 재전송은 처음 응답 그대로 + Idempotent-Replayed. */
  @Post()
  run(
    @Req() session: OwnerSessionRequest, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<ContactImportResponse> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 201, (client) => this.imports.run(client, shopId, body));
  }
}
