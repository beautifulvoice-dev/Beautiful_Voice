import { Body, Controller, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { AppointmentM1Service } from '../../appointments-m1/appointment-m1.service';
import type { WriteRequest, WriteResponse } from '../../common/idempotent-write';
import { JsonRepresentation } from '../../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest, type OwnerSurface } from '../../common/owner-shop.guard';
import { CustomerService } from '../../customers/customer.service';
import { DatabaseService } from '../../database.service';
import { linkCustomer } from '../customer-link';
import { HomeCardAcceptService } from './home-card-accept.service';

type Request = OwnerSessionRequest & WriteRequest & { ownerSurface?: OwnerSurface };

/**
 * 예약 등록 카드 수락 미리 보기·수락, 문의 카드 답장(/accept/preview·/accept·/reply). 파일 위치·주소는 v2.6.2 A7을 따르고,
 * 본문·응답·오류 코드는 지금 저장소 계약(actions.openapi.yaml, #229)을 따른다 — 초안과 다른 이름은 PM 질문 #145·#146 대기.
 * 지금 계약의 /preview 주소도 CompletionReadController가 카드 종류로 갈라 같은 처리로 보낸다.
 */
@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
@JsonRepresentation()
export class HomeCardAcceptController {
  private readonly service: HomeCardAcceptService;

  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service, private readonly customers: CustomerService) {
    this.service = new HomeCardAcceptService(appointments, customers);
  }

  /** 저장 없이 수락 결과(경고·고객·확정 문자 계획)를 미리 본다. 읽기만 하므로 Idempotency-Key가 없다. */
  @Post(':id/accept/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  preview(@Param('id') id: string, @Req() request: Request, @Body() input: unknown) {
    return this.service.preview(this.database, request.ownerSession.shopId, id, input);
  }

  @Post(':id/accept')
  accept(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return this.service.accept(this.database, request.ownerSession.shopId, id, request, response);
  }

  /** 손님 묻기 카드 답(#297 나5). */
  @Post(':id/link-customer')
  link(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return linkCustomer(this.database, { appointments: this.appointments, customers: this.customers }, request.ownerSession.shopId, id, request, response);
  }

  @Post(':id/reply')
  reply(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return this.service.reply(this.database, request.ownerSession.shopId, id, request, response);
  }
}
