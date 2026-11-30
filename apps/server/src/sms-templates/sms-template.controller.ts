import type { SmsTemplate, SmsTemplateListResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, Param, Patch, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { SmsTemplateService } from './sms-template.service';

// 문자 양식 API(sms.openapi.yaml). ADR-0009 A단계 새 리소스 — 매장은 OwnerSessionGuard가 확인한 세션에서만 정한다.
// 다른 매장 양식 id는 RLS + shop_id 조건으로 안 보여 404가 된다.
@Controller('api/sms-templates')
@UseGuards(OwnerSessionGuard)
export class SmsTemplateController {
  constructor(private readonly database: DatabaseService, private readonly templates: SmsTemplateService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() session: OwnerSessionRequest): Promise<SmsTemplateListResponse> {
    const { shopId } = session.ownerSession;
    return { items: await this.database.withShop(shopId, (client) => this.templates.list(client, shopId)) };
  }

  @Patch(':templateId')
  update(
    @Req() session: OwnerSessionRequest, @Param('templateId') templateId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<SmsTemplate> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.templates.update(client, shopId, templateId, body));
  }
}
