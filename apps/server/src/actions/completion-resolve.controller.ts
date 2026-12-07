import { Controller, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import type { WriteRequest, WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { CustomerService } from '../customers/customer.service';
import { DatabaseService } from '../database.service';
import { cancelPreVisit } from '../sms/cancel-pre-visit';
import { queueApprovedPostVisit } from '../sms/post-visit-queue';
import { WalletService } from '../wallet/wallet.service';
import { CompletionBatchService } from './completion-batch.service';
import { CompletionResolveService } from './completion-resolve.service';

@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
@JsonRepresentation()
export class CompletionResolveController {
  private readonly resolver: CompletionResolveService;
  private readonly batch: CompletionBatchService;

  constructor(private readonly database: DatabaseService, appointments: AppointmentM1Service, customers: CustomerService, wallet: WalletService) {
    this.resolver = new CompletionResolveService(appointments, customers, wallet, { cancelPreVisit, queuePostVisit: queueApprovedPostVisit });
    this.batch = new CompletionBatchService(this.resolver);
  }

  @Post('resolve-batch')
  resolveBatch(@Req() request: OwnerSessionRequest & WriteRequest, @Res({ passthrough: true }) response: WriteResponse) {
    return this.batch.resolveBatch(this.database, request.ownerSession.shopId, request, response);
  }

  @Post(':id/resolve')
  resolve(@Param('id') id: string, @Req() request: OwnerSessionRequest & WriteRequest, @Res({ passthrough: true }) response: WriteResponse) {
    return this.resolver.resolve(this.database, request.ownerSession.shopId, id, request, response);
  }
}
