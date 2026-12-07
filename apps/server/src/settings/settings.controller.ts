import type { AppointmentRules, BusinessHoursBody, BusinessHoursResponse, Closure, ShopInfo } from '@bv/contracts';
import { toDayList } from '@bv/scheduling/shop-settings';
import { Body, Controller, Delete, Get, Header, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { SettingsService } from './settings.service';

const shopInfoData = (shopInfo: ShopInfo) => ({ shopInfo });
// 공통 응답의 영업시간은 요일 배열 하나(GET·PUT 같은 모양). 옛 JSON은 요일 키 객체 + businessHoursByDay 그대로 — 쓰는 곳이 옮긴 뒤 지운다.
const hoursData = ({ businessHours }: BusinessHoursBody) => ({ businessHours: toDayList(businessHours) });
const closuresData = ({ items }: { items: Closure[] }) => ({ closures: items });
const closureData = (closure: Closure) => ({ closure });

// 계약 #42 "설정" 묶음 중 BEA-166(영업시간·매장 안내 정보·휴무). 메뉴·담당자(BEA-167)는 별도 컨트롤러.
// 세션 주소(/api/settings/…, /api/closures)만 받는다. 매장은 세션으로 정한다(ADR-0009).
// 공통 응답(@JsonRepresentation)은 Accept로 고른다. 옛 표현(Accept: application/json)은 그대로다.
@Controller('api')
@UseGuards(ShopSessionGuard)
export class SettingsController {
  constructor(private readonly database: DatabaseService, private readonly settings: SettingsService) {}

  @Get('settings/business-hours')
  @JsonRepresentation(hoursData)
  @Header('Cache-Control', 'no-store')
  businessHours(@OwnerShopId() shopId: string): Promise<BusinessHoursResponse> {
    return this.database.withShop(shopId, (client) => this.settings.businessHours(client, shopId));
  }

  @Put('settings/business-hours')
  @JsonRepresentation(hoursData)
  saveBusinessHours(
    @OwnerShopId() shopId: string, @Body() body: { businessHours?: unknown } | undefined,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<BusinessHoursBody> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveBusinessHours(client, shopId, body?.businessHours));
  }

  @Get('settings/shop-info')
  @JsonRepresentation(shopInfoData)
  @Header('Cache-Control', 'no-store')
  shopInfo(@OwnerShopId() shopId: string): Promise<ShopInfo> {
    return this.database.withShop(shopId, (client) => this.settings.shopInfo(client, shopId));
  }

  @Put('settings/shop-info')
  @JsonRepresentation(shopInfoData)
  saveShopInfo(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<ShopInfo> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveShopInfo(client, shopId, body));
  }

  @Get('settings/appointment-rules')
  @JsonRepresentation()
  @Header('Cache-Control', 'no-store')
  appointmentRules(@OwnerShopId() shopId: string): Promise<AppointmentRules> {
    return this.database.withShop(shopId, (client) => this.settings.appointmentRules(client, shopId));
  }

  @Put('settings/appointment-rules')
  @JsonRepresentation()
  saveAppointmentRules(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentRules> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.settings.saveAppointmentRules(client, shopId, body));
  }

  @Get('closures')
  @JsonRepresentation(closuresData)
  @Header('Cache-Control', 'no-store')
  closures(@OwnerShopId() shopId: string): Promise<{ items: Closure[] }> {
    return this.database.withShop(shopId, (client) => this.settings.closures(client, shopId));
  }

  @Post('closures')
  @JsonRepresentation(closureData)
  addClosure(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Closure> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.settings.addClosure(client, shopId, body ?? {}));
  }

  @Delete('closures/:closureId')
  @JsonRepresentation()
  async removeClosure(
    @OwnerShopId() shopId: string, @Param('closureId') closureId: string,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<void> {
    await idempotentWrite(this.database, shopId, request, response, 204,
      async (client) => { await this.settings.removeClosure(client, shopId, closureId); return null; });
  }
}
