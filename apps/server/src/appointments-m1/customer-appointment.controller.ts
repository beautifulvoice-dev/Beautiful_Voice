import type { AppointmentListResponse } from '@bv/contracts';
import { Controller, Get, Header, Param, Query, UseFilters, UseGuards } from '@nestjs/common';
import { AppointmentListExceptionFilter } from '../common/api-exception.filter';
import { ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { AppointmentM1Service } from './appointment-m1.service';

// 고객에 딸린 예약 목록(계약 GET /api/customers/{customerId}/appointments, 정본 M6-R9).
// 예약 리소스라 예약 서비스를 쓰고, 주소는 고객 소속이 읽히게 둔다(CLAUDE.md API 설계). 매장은 세션으로 정한다(ADR-0009).
// 예약 목록(GET /api/appointments)처럼 성공·오류 모두 늘 { success, data, error }다.
@Controller('api/customers/:customerId/appointments')
@UseGuards(ShopSessionGuard)
export class CustomerAppointmentController {
  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseFilters(AppointmentListExceptionFilter)
  list(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Query('when') when: unknown,
    @Query('cursor') cursor?: string | string[], @Query('limit') limit?: string | string[],
  ): Promise<AppointmentListResponse> {
    return this.database.withShopSnapshot(shopId, (client) =>
      this.appointments.listForCustomer(client, shopId, customerId, { when, cursor, limit }));
  }
}
