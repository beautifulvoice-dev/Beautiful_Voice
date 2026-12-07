import type { ImportJob, ImportReport } from '@bv/contracts';
import { Body, Controller, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { CustomerImportService, type ImportOutcome } from './customer-import.service';

// 고객 장부 가져오기 API(imports.openapi.yaml). ADR-0009 A단계 새 리소스 — 매장은 세션에서만 정한다(주소에 shopId 없음).
// 공통 응답(@JsonRepresentation)은 Accept로 고른다. 미리 보기는 저장하지 않는 계산이라 리소스 이름 대신 report로 감싼다.
const reportData = (report: ImportReport) => ({ report });
const customerImportData = (customerImport: ImportJob) => ({ customerImport });
@Controller('api/customer-imports')
@UseGuards(OwnerSessionGuard)
export class CustomerImportController {
  constructor(private readonly database: DatabaseService, private readonly imports: CustomerImportService) {}

  /** 저장하지 않아 Idempotency-Key를 받지 않는다(same-name-check·카드 preview와 같은 예외). */
  @Post('preview')
  @JsonRepresentation(reportData)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  preview(@Req() session: OwnerSessionRequest, @Body() body: unknown): Promise<ImportReport> {
    const { shopId } = session.ownerSession;
    return this.database.withShop(shopId, (client) => this.imports.preview(client, shopId, body));
  }

  /** 새로 가져오면 201, 같은 파일을 이미 가져왔으면 200 + 그때 결과. 같은 키 재전송은 처음 응답 그대로. */
  @Post()
  @JsonRepresentation(customerImportData)
  async run(
    @Req() session: OwnerSessionRequest, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<ImportJob> {
    const { shopId, userId } = session.ownerSession;
    const outcome = await idempotentWrite<ImportOutcome>(this.database, shopId, request, response, (o) => (o.created ? 201 : 200),
      (client) => this.imports.run(client, shopId, userId, body));
    return outcome.job;
  }
}
