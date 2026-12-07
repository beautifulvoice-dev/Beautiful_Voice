import type { SmsTemplate, SmsTemplateListResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, Param, Patch, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { SmsTemplateService } from './sms-template.service';

// 문자 양식 API(sms.openapi.yaml). ADR-0009 A단계 새 리소스 — 매장은 OwnerSessionGuard가 확인한 세션에서만 정한다.
// 다른 매장 양식 id는 RLS + shop_id 조건으로 안 보여 404가 된다.
// 공통 응답(@JsonRepresentation)은 Accept로 고른다. 옛 표현(Accept: application/json)은 그대로다.
const smsTemplatesData = ({ items }: SmsTemplateListResponse) => ({ smsTemplates: items });
const smsTemplateData = (smsTemplate: SmsTemplate) => ({ smsTemplate });

@Controller('api/sms-templates')
@UseGuards(OwnerSessionGuard)
export class SmsTemplateController {
  constructor(private readonly database: DatabaseService, private readonly templates: SmsTemplateService) {}

  @Get()
  @JsonRepresentation(smsTemplatesData)
  @Header('Cache-Control', 'no-store')
  async list(@Req() session: OwnerSessionRequest): Promise<SmsTemplateListResponse> {
    const { shopId } = session.ownerSession;
    return { items: await this.database.withShop(shopId, (client) => this.templates.list(client, shopId)) };
  }

  @Patch(':templateId')
  @JsonRepresentation(smsTemplateData)
  update(
    @Req() session: OwnerSessionRequest, @Param('templateId') templateId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<SmsTemplate> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.templates.update(client, shopId, templateId, body));
  }
}
