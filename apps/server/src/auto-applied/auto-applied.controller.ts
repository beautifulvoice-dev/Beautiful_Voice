import { Controller, Get, Header, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import type { WriteRequest, WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { listAutoApplied, undoAutoApplied } from './auto-applied.service';

// #297 나4. GET /api/auto-applied(최근 자동 반영), POST /api/undo/{id}(24시간 되돌리기).
@Controller('api')
@UseGuards(OwnerSessionGuard)
export class AutoAppliedController {
  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service) {}

  @Get('auto-applied')
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation(pageData('autoApplied'))
  list(@Req() request: OwnerSessionRequest, @Query() query: Parameters<typeof listAutoApplied>[2]) {
    const { shopId } = request.ownerSession;
    return this.database.withShopSnapshot(shopId, (client) => listAutoApplied(client, shopId, query));
  }

  @Post('undo/:id')
  @JsonRepresentation()
  undo(@Param('id') id: string, @Req() request: OwnerSessionRequest & WriteRequest, @Res({ passthrough: true }) response: WriteResponse) {
    return undoAutoApplied(this.database, this.appointments, request.ownerSession.shopId, id, request, response);
  }
}
