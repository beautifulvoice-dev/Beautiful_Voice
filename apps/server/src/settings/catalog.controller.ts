import type { Menu, Staff } from '@bv/contracts';
import { Body, Controller, Get, Header, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { CatalogService } from './catalog.service';

const menusData = ({ items }: { items: Menu[] }) => ({ menus: items });
const menuData = (menu: Menu) => ({ menu });
const staffData = ({ items }: { items: Staff[] }) => ({ staff: items });
// staff는 단수·복수가 같은 낱말이라 하나일 때도 staff다(목록은 배열, 하나는 객체 — api-rules R4).
// 1단계 호환: 배포 전에 열어 둔 웹은 staffMember를 읽는다. 웹이 모두 staff를 읽게 된 뒤 2단계에서 staffMember를 뺀다.
const staffMemberData = (staff: Staff) => ({ staff, staffMember: staff });

// 계약 #42 "설정" 묶음 중 BEA-167(메뉴·담당자). version과 숨김(active)이 있어 영업시간·휴무와 따로 둔다(설계 D2).
// 세션 주소(/api/menus, /api/staff)만 받는다. 매장은 세션으로 정한다(ADR-0009).
// 공통 응답(@JsonRepresentation)은 Accept로 고른다. 캘린더처럼 Accept: application/json으로 부르면 지금 모양 그대로다.
@Controller('api')
@UseGuards(ShopSessionGuard)
export class CatalogController {
  constructor(private readonly database: DatabaseService, private readonly catalog: CatalogService) {}

  @Get('menus')
  @JsonRepresentation(menusData)
  @Header('Cache-Control', 'no-store')
  menus(@OwnerShopId() shopId: string, @Query('includeInactive') includeInactive?: string): Promise<{ items: Menu[] }> {
    return this.database.withShop(shopId, (client) => this.catalog.menus(client, shopId, includeInactive === 'true'));
  }

  @Post('menus')
  @JsonRepresentation(menuData)
  addMenu(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Menu> {
    return idempotentWrite(this.database, shopId, request, response, 201, (client) => this.catalog.addMenu(client, shopId, body));
  }

  @Patch('menus/:menuId')
  @JsonRepresentation(menuData)
  updateMenu(
    @OwnerShopId() shopId: string, @Param('menuId') menuId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Menu> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.catalog.updateMenu(client, shopId, menuId, body));
  }

  @Get('staff')
  @JsonRepresentation(staffData)
  @Header('Cache-Control', 'no-store')
  staff(@OwnerShopId() shopId: string, @Query('includeInactive') includeInactive?: string): Promise<{ items: Staff[] }> {
    return this.database.withShop(shopId, (client) => this.catalog.staff(client, shopId, includeInactive === 'true'));
  }

  @Post('staff')
  @JsonRepresentation(staffMemberData)
  addStaff(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Staff> {
    return idempotentWrite(this.database, shopId, request, response, 201, (client) => this.catalog.addStaff(client, shopId, body));
  }

  @Patch('staff/:staffId')
  @JsonRepresentation(staffMemberData)
  updateStaff(
    @OwnerShopId() shopId: string, @Param('staffId') staffId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Staff> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.catalog.updateStaff(client, shopId, staffId, body));
  }
}
