import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import { CustomerService } from '../customers/customer.service';
import { DatabaseService } from '../database.service';
import { listCompletionActions, previewCompletionAction } from './completion-read.service';
import { HomeCardAcceptService, homeCardKind } from './home-card-accept.service';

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

  @Post(':id/preview')
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation()
  @HttpCode(200)
  async preview(@Req() request: OwnerSessionRequest, @Param('id') id: string, @Body() input: unknown) {
    const { shopId } = request.ownerSession;
    // 예약·문의 카드(S05)는 수락과 같은 쓰기를 해 보고 되돌린다(쓰기 트랜잭션). 문의 카드는 서비스가 409 WRONG_KIND.
    const kind = await this.database.withShopSnapshot(shopId, (client) => homeCardKind(client, shopId, id));
    if (kind === 'booking_registration' || kind === 'inquiry') return this.homeCards.preview(this.database, shopId, id, input);
    return this.database.withShopSnapshot(shopId, (client) => previewCompletionAction(client, shopId, id, input));
  }
}
