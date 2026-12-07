import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { listCompletionActions, previewCompletionAction } from './completion-read.service';

@Controller('api/actions')
@UseGuards(OwnerSessionGuard)
export class CompletionReadController {
  constructor(private readonly database: DatabaseService) {}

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
  preview(@Req() request: OwnerSessionRequest, @Param('id') id: string, @Body() input: unknown) {
    const { shopId } = request.ownerSession;
    return this.database.withShopSnapshot(shopId, (client) => previewCompletionAction(client, shopId, id, input));
  }
}
