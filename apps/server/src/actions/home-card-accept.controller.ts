import { Controller, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import type { WriteRequest, WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest, type OwnerSurface } from '../common/owner-shop.guard';
import { CustomerService } from '../customers/customer.service';
import { DatabaseService } from '../database.service';
import { HomeCardAcceptService } from './home-card-accept.service';

type Request = OwnerSessionRequest & WriteRequest & { ownerSurface?: OwnerSurface };

/** S05 예약 등록 카드 수락·문의 카드 완료(계약 /accept·/reply). 미리 보기는 완료 카드와 같은 /preview 주소라 CompletionReadController가 가른다. */
@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
@JsonRepresentation()
export class HomeCardAcceptController {
  private readonly service: HomeCardAcceptService;

  constructor(private readonly database: DatabaseService, appointments: AppointmentM1Service, customers: CustomerService) {
    this.service = new HomeCardAcceptService(appointments, customers);
  }

  @Post(':id/accept')
  accept(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return this.service.accept(this.database, request.ownerSession.shopId, id, request, response);
  }

  @Post(':id/reply')
  reply(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return this.service.reply(this.database, request.ownerSession.shopId, id, request, response);
  }
}
