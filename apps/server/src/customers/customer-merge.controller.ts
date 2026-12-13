import type { CustomerMergeResponse } from '@bv/contracts';
import { Body, Controller, Param, Post, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { AppointmentListExceptionFilter } from '../common/api-exception.filter';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { OwnerShopId, ShopSessionGuard } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { CustomerMergeService, type CustomerMergeRefused } from './customer-merge.service';

// 번호 합치기(계약 POST /api/customers/{customerId}/merges, 정본 M6-R10). customerId = 남는 고객.
// 고객 화면(번호가 부딪힌 안내)과 홈 고르기 카드가 같은 주소를 쓴다. 성공·오류 모두 늘 { success, data, error }다.
@Controller('api/customers/:customerId/merges')
@UseGuards(ShopSessionGuard)
export class CustomerMergeController {
  constructor(private readonly database: DatabaseService, private readonly merges: CustomerMergeService) {}

  @Post()
  @UseFilters(AppointmentListExceptionFilter)
  merge(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CustomerMergeResponse | CustomerMergeRefused> {
    return idempotentWrite(this.database, shopId, request, response, (result) => (result.success ? 200 : 409),
      (client) => this.merges.merge(client, shopId, customerId, body));
  }
}
