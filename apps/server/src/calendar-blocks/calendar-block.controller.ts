import type { CalendarBlock, Page } from '@bv/contracts';
import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { readCalendarRange } from '../common/calendar-range';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { OwnerShopAliasGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { listActiveBlocks } from './block-queries';
import { CalendarBlockService } from './calendar-block.service';

const blockData = (calendarBlock: CalendarBlock) => ({ calendarBlock });

// 계약 #42 캘린더 차단 등록·수정·제거(BEA-179, 설계 09 D2).
@Controller(['api/shops/:shopId/calendar-blocks', 'api/calendar-blocks'])
@UseGuards(OwnerShopAliasGuard)
export class CalendarBlockController {
  constructor(private readonly database: DatabaseService, private readonly blocks: CalendarBlockService) {}

  @Get()
  @JsonRepresentation(pageData<CalendarBlock>('calendarBlocks'))
  @Header('Cache-Control', 'no-store')
  list(
    @OwnerShopId() shopId: string, @Query('from') from: unknown, @Query('to') to: unknown,
    @Query('cursor') cursor?: string | string[], @Query('limit') limit?: string | string[],
  ): Promise<Page<CalendarBlock>> {
    const range = readCalendarRange(from, to);
    return this.database.withShopSnapshot(shopId, (client) => listActiveBlocks(client, shopId, range, cursor, limit));
  }

  @Post()
  @JsonRepresentation(blockData)
  create(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CalendarBlock> {
    return idempotentWrite(this.database, shopId, request, response, 201, (client) => this.blocks.create(client, shopId, body));
  }

  @Patch(':blockId')
  @JsonRepresentation(blockData)
  update(
    @OwnerShopId() shopId: string, @Param('blockId') id: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CalendarBlock> {
    return idempotentWrite(this.database, shopId, request, response, 200, (client) => this.blocks.update(client, shopId, id, body));
  }

  @Delete(':blockId')
  @JsonRepresentation()
  async remove(
    @OwnerShopId() shopId: string, @Param('blockId') id: string, @Query('version') version: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<void> {
    await idempotentWrite(this.database, shopId, request, response, 204,
      async (client) => { await this.blocks.remove(client, shopId, id, version); return null; });
  }
}
