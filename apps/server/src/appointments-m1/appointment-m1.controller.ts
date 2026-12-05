import type { Appointment, AppointmentListResponse, AppointmentSaved, BookingWarning, CalendarResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Put, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { EnvelopeExceptionFilter } from '../common/api-exception.filter';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { OwnerShopAliasGuard, OwnerShopGuard, OwnerShopId } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { AppointmentM1Service } from './appointment-m1.service';

const savedAppointment = ({ warnings, ...appointment }: AppointmentSaved) => ({ appointment, warnings });

// 계약 #42 예약 등록·상세·변경과 상태 바꾸기. 이전 요청의 재시도를 위해 PUT /status도 제공한다.
@Controller(['api/shops/:shopId/appointments', 'api/appointments'])
@UseGuards(OwnerShopAliasGuard)
export class AppointmentM1Controller {
  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseFilters(EnvelopeExceptionFilter)
  list(
    @OwnerShopId() shopId: string, @Query('from') from: unknown, @Query('to') to: unknown,
    @Query('cursor') cursor?: string | string[], @Query('limit') limit?: string | string[],
  ): Promise<AppointmentListResponse> {
    return this.database.withShopSnapshot(shopId, (client) => this.appointments.list(client, shopId, { from, to, cursor, limit }));
  }

  @Post()
  @JsonRepresentation(savedAppointment)
  create(
    @OwnerShopId() shopId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentSaved> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.appointments.create(client, shopId, body));
  }

  /** 저장 전 경고 미리 보기(설계 12 D4) — 쓰지 않으므로 Idempotency-Key 없음. 200 { warnings }. */
  @Post('preview-warnings')
  @JsonRepresentation()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  previewWarnings(@OwnerShopId() shopId: string, @Body() body: unknown): Promise<{ warnings: BookingWarning[] }> {
    return this.database.withShop(shopId, (client) => this.appointments.previewWarnings(client, shopId, body));
  }

  @Get(':appointmentId')
  @JsonRepresentation((appointment: Appointment) => ({ appointment }))
  @Header('Cache-Control', 'no-store')
  find(@OwnerShopId() shopId: string, @Param('appointmentId') id: string): Promise<Appointment> {
    return this.database.withShop(shopId, (client) => this.appointments.find(client, shopId, id));
  }

  @Patch(':appointmentId')
  @JsonRepresentation(savedAppointment)
  update(
    @OwnerShopId() shopId: string, @Param('appointmentId') id: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentSaved> {
    const changesStatus = body !== null && typeof body === 'object' && Object.hasOwn(body, 'status');
    return idempotentWrite(this.database, shopId, request, response, 200, (client) =>
      changesStatus ? this.appointments.setStatus(client, shopId, id, body) : this.appointments.update(client, shopId, id, body));
  }
}

// 계약 #42 캘린더 조회(BEA-175). 읽기라 Idempotency-Key 없음.
@Controller('api/shops/:shopId')
@UseGuards(OwnerShopGuard)
export class CalendarM1Controller {
  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service) {}

  @Get('calendar')
  @Header('Cache-Control', 'no-store')
  calendar(@Param('shopId') shopId: string, @Query('from') from: unknown, @Query('to') to: unknown): Promise<CalendarResponse> {
    // 예약·차단·담당자를 한 읽기 스냅샷에서 조립한다(설계 09 D5).
    return this.database.withShopSnapshot(shopId, (client) => this.appointments.calendar(client, shopId, { from, to }));
  }

  @Put('appointments/:appointmentId/status')
  setStatus(
    @Param('shopId') shopId: string, @Param('appointmentId') id: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentSaved> {
    return idempotentWrite(this.database, shopId, request, response, 200,
      (client) => this.appointments.setStatus(client, shopId, id, body));
  }
}
