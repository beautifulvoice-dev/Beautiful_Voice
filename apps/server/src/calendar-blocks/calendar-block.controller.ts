import type { CalendarBlock, Page } from '@bv/contracts';
import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { readCalendarRange } from '../common/calendar-range';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { ManualSource, ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import type { SourceChannel } from '../common/source-channel';
import { DatabaseService } from '../database.service';
import { listActiveBlocks } from './block-queries';
import { CalendarBlockService } from './calendar-block.service';

const blockData = (calendarBlock: CalendarBlock) => ({ calendarBlock });

// 계약 #42 캘린더 차단 등록·수정·제거(BEA-179, 설계 09 D2). 매장은 세션으로 정한다(ADR-0009).
// Accept가 공통 미디어 타입이면 { success, data, error }로 감싼다(DELETE 204는 빈 본문). 아니면 지금 모양 그대로.
@Controller('api/calendar-blocks')
@UseGuards(ShopSessionGuard)
export class CalendarBlockController {
  constructor(private readonly database: DatabaseService, private readonly blocks: CalendarBlockService) {}

  @JsonRepresentation(pageData<CalendarBlock>('calendarBlocks'))
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @OwnerShopId() shopId: string, @Query('from') from: unknown, @Query('to') to: unknown,
    @Query('cursor') cursor?: string | string[], @Query('limit') limit?: string | string[],
  ): Promise<Page<CalendarBlock>> {
    const range = readCalendarRange(from, to);
    return this.database.withShopSnapshot(shopId, (client) => listActiveBlocks(client, shopId, range, cursor, limit));
  }

  @JsonRepresentation(blockData)
  @Post()
  create(
    @OwnerShopId() shopId: string, @Body() body: unknown, @ManualSource() source: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CalendarBlock> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.blocks.create(client, shopId, body, source));
  }

  @JsonRepresentation(blockData)
  @Patch(':blockId')
  update(
    @OwnerShopId() shopId: string, @Param('blockId') id: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CalendarBlock> {
    return idempotentWrite(this.database, shopId, request, response, 200, (client) => this.blocks.update(client, shopId, id, body));
  }

  @JsonRepresentation()
  @Delete(':blockId')
  async remove(
    @OwnerShopId() shopId: string, @Param('blockId') id: string, @Query('version') version: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<void> {
    await idempotentWrite(this.database, shopId, request, response, 204,
      async (client) => { await this.blocks.remove(client, shopId, id, version); return null; });
  }
}
