import type { AppointmentRules, BusinessHoursBody, BusinessHoursResponse, Closure, ShopInfo } from '@bv/contracts';
import { Body, Controller, Delete, Get, Header, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { OwnerShopAliasGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { SettingsService } from './settings.service';

// 계약 #42 "설정" 묶음 중 BEA-166(영업시간·매장 안내 정보·휴무). 메뉴·담당자(BEA-167)는 별도 컨트롤러.
@Controller(['api/shops/:shopId', 'api'])
@UseGuards(OwnerShopAliasGuard)
export class SettingsController {
  constructor(private readonly database: DatabaseService, private readonly settings: SettingsService) {}

  @Get('settings/business-hours')
  @Header('Cache-Control', 'no-store')
  businessHours(@OwnerShopId() shopId: string): Promise<BusinessHoursResponse> {
    return this.database.withShop(shopId, (client) => this.settings.businessHours(client, shopId));
  }

  @Put('settings/business-hours')
  saveBusinessHours(
    @OwnerShopId() shopId: string, @Body() body: { businessHours?: unknown } | undefined,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<BusinessHoursBody> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveBusinessHours(client, shopId, body?.businessHours));
  }

  @Get('settings/shop-info')
  @Header('Cache-Control', 'no-store')
  shopInfo(@OwnerShopId() shopId: string): Promise<ShopInfo> {
    return this.database.withShop(shopId, (client) => this.settings.shopInfo(client, shopId));
  }

  @Put('settings/shop-info')
  saveShopInfo(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<ShopInfo> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveShopInfo(client, shopId, body));
  }

  @Get('settings/appointment-rules')
  @Header('Cache-Control', 'no-store')
  appointmentRules(@OwnerShopId() shopId: string): Promise<AppointmentRules> {
    return this.database.withShop(shopId, (client) => this.settings.appointmentRules(client, shopId));
  }

  @Put('settings/appointment-rules')
  saveAppointmentRules(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentRules> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveAppointmentRules(client, shopId, body));
  }

  @Get('closures')
  @Header('Cache-Control', 'no-store')
  closures(@OwnerShopId() shopId: string): Promise<{ items: Closure[] }> {
    return this.database.withShop(shopId, (client) => this.settings.closures(client, shopId));
  }

  @Post('closures')
  addClosure(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Closure> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.settings.addClosure(client, shopId, body ?? {}));
  }

  @Delete('closures/:closureId')
  async removeClosure(
    @OwnerShopId() shopId: string, @Param('closureId') closureId: string,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<void> {
    await idempotentWrite(this.database, shopId, request, response, 204,
      async (client) => { await this.settings.removeClosure(client, shopId, closureId); return null; });
  }
}
