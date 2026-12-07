import { Controller, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { WriteRequest, WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { dismiss, reopen, undismiss } from './completion-dismiss.service';

type Request = OwnerSessionRequest & WriteRequest;

@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
@JsonRepresentation()
export class CompletionDismissController {
  constructor(private readonly database: DatabaseService) {}

  @Post(':id/dismiss')
  dismiss(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return dismiss(this.database, request.ownerSession.shopId, id, request, response);
  }

  @Post(':id/undismiss')
  undismiss(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return undismiss(this.database, request.ownerSession.shopId, id, request, response);
  }

  @Post(':id/reopen')
  reopen(@Param('id') id: string, @Req() request: Request, @Res({ passthrough: true }) response: WriteResponse) {
    return reopen(this.database, request.ownerSession.shopId, id, request, response);
  }
}
