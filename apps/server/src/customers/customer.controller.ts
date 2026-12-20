import type { Customer, CustomerListItem, CustomerNote, Page, SameNameCheckResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation, pageData } from '../common/json-representation';
import { ManualSource, ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import type { SourceChannel } from '../common/source-channel';
import { DatabaseService } from '../database.service';
import { CustomerNoteService } from './customer-notes.service';
import { CustomerService } from './customer.service';

// 계약 #42 "고객" 묶음: BEA-172(등록·검색·수정·동명이인) + BEA-173(비활성화·재활성화).
// 검색어 q에 전화번호가 들어갈 수 있다 — 이 경로의 URL을 로그에 남기지 않는다(절대 규칙 8, 설계 D4).
// Accept가 공통 미디어 타입이면 { success, data, error }로 감싼다(data 안은 리소스 이름). 아니면 지금 모양 그대로.
@Controller('api/customers')
@UseGuards(ShopSessionGuard)
export class CustomerController {
  constructor(
    private readonly database: DatabaseService,
    private readonly customers: CustomerService,
    private readonly notes: CustomerNoteService,
  ) {}

  // 목록 줄은 선불 잔액·대표 횟수권을 함께 싣는다(디자인 목록 줄) — 줄마다 지갑을 따로 부르지 않게.
  @JsonRepresentation(pageData<CustomerListItem>('customers'))
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @OwnerShopId() shopId: string,
    @Query() query: { q?: string; includeInactive?: string; active?: string; cursor?: string; limit?: string },
  ): Promise<Page<CustomerListItem>> {
    return this.database.withShop(shopId, (client) => this.customers.list(client, shopId, query));
  }

  @JsonRepresentation(customerData)
  @Post()
  create(
    @OwnerShopId() shopId: string, @Body() body: unknown, @ManualSource() source: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Customer> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.customers.create(client, shopId, body, source));
  }

  // 저장하지 않는 조회라 POST지만 Idempotency-Key가 없다(계약 #42).
  @JsonRepresentation()
  @Post('same-name-check')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  sameNameCheck(@OwnerShopId() shopId: string, @Body() body: unknown): Promise<SameNameCheckResponse> {
    return this.database.withShop(shopId, (client) => this.customers.sameNameCheck(client, shopId, body));
  }

  @JsonRepresentation(customerData)
  @Get(':customerId')
  @Header('Cache-Control', 'no-store')
  get(@OwnerShopId() shopId: string, @Param('customerId') customerId: string): Promise<Customer> {
    return this.database.withShop(shopId, (client) => this.customers.get(client, shopId, customerId));
  }

  @JsonRepresentation(customerData)
  @Patch(':customerId')
  update(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Customer> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.customers.update(client, shopId, customerId, body));
  }

  // 옛 동작 주소(deprecated) — 새 호출은 PATCH { active } / { smsOptOut }. 앱이 쓰지 않는 것을 확인한 뒤 지운다.
  // 삭제 대신 비활성화, 다시 살리기. 예약은 자동 취소하지 않는다(결정 R30·S4).
  @JsonRepresentation(customerData)
  @Put(':customerId/active')
  setActive(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Customer> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.customers.setActive(client, shopId, customerId, body));
  }

  // 문자 수신 거부(rev.3.1 §4.1, BEA-227 ④). 다른 기능(대기 문자·카드)에 영향이 있는 스위치라 PATCH와 따로 둔다(/active와 같은 이유).
  @JsonRepresentation(customerData)
  @Put(':customerId/sms-opt-out')
  setSmsOptOut(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<Customer> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.customers.setSmsOptOut(client, shopId, customerId, body));
  }

  // 누적 기록(rev.3.1 §4.1, BEA-227 ③). 쓰기만 — 고치기·지우기 경로는 없다. 기록 내용이 있는 경로라 본문을 로그에 남기지 않는다.
  @JsonRepresentation(pageData<CustomerNote>('notes'))
  @Get(':customerId/notes')
  @Header('Cache-Control', 'no-store')
  listNotes(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Query() query: { cursor?: string; limit?: string },
  ): Promise<Page<CustomerNote>> {
    return this.database.withShop(shopId, (client) => this.notes.list(client, shopId, customerId, query));
  }

  @JsonRepresentation((note: CustomerNote) => ({ note }))
  @Post(':customerId/notes')
  addNote(
    @OwnerShopId() shopId: string, @Param('customerId') customerId: string, @Body() body: unknown,
    @ManualSource() source: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CustomerNote> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.notes.add(client, shopId, customerId, body, source));
  }
}

function customerData(customer: Customer) {
  return { customer };
}
