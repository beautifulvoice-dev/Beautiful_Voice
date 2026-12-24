import type { CardEvidencePage } from '@bv/contracts';
import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import { CustomerService } from '../customers/customer.service';
import { DatabaseService } from '../database.service';
import { listCardEvidence } from './card-evidence';
import { listCompletionActions, previewCompletionAction } from './completion-read.service';
import { HomeCardAcceptService, homeCardKind } from './accept/home-card-accept.service';

@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
export class CompletionReadController {
  private readonly homeCards: HomeCardAcceptService;

  constructor(private readonly database: DatabaseService, appointments: AppointmentM1Service, customers: CustomerService) {
    this.homeCards = new HomeCardAcceptService(appointments, customers);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation(pageData('actions'))
  list(@Req() request: OwnerSessionRequest, @Query() query: Parameters<typeof listCompletionActions>[2]) {
    const { shopId } = request.ownerSession;
    return this.database.withShopSnapshot(shopId, (client) => listCompletionActions(client, shopId, query));
  }

  @Get(':id/evidence')
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation(({ items }: CardEvidencePage) => ({ evidence: items }))
  evidence(@Req() request: OwnerSessionRequest, @Param('id') id: string) {
    const { shopId } = request.ownerSession;
    return this.database.withShopSnapshot(shopId, (client) => listCardEvidence(client, shopId, id));
  }

  @Post(':id/preview')
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation()
  @HttpCode(200)
  async preview(@Req() request: OwnerSessionRequest, @Param('id') id: string, @Body() input: unknown) {
    const { shopId } = request.ownerSession;
    // 예약·문의 카드는 /accept/preview와 같은 처리다(지금 계약의 /preview 주소, 웹 #248이 쓴다). 문의 카드는 409 WRONG_KIND.
    const kind = await this.database.withShopSnapshot(shopId, (client) => homeCardKind(client, shopId, id));
    if (kind === 'booking_registration' || kind === 'inquiry' || kind === 'booking_change' || kind === 'booking_cancel') return this.homeCards.preview(this.database, shopId, id, input);
    return this.database.withShopSnapshot(shopId, (client) => previewCompletionAction(client, shopId, id, input));
  }
}
