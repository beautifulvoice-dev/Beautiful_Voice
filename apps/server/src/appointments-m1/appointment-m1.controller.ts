import type { CalendarReadAppointment, CalendarReadAppointmentListResponse, AppointmentSaved, BookingWarning, RevertibleAppointmentListResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { AppointmentListExceptionFilter } from '../common/api-exception.filter';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { ManualSource, ShopSessionGuard, OwnerShopId } from '../common/owner-shop.guard';
import type { SourceChannel } from '../common/source-channel';
import { DatabaseService } from '../database.service';
import { settleBookingSmsOnRevert } from '../sms/booking-revert-sms';
import { AppointmentM1Service } from './appointment-m1.service';

// 확정 문자 계획(confirmationSms)은 본문에 sendConfirmation을 보낸 저장에만 온다 — 예약 칸이 아니라 옆에 둔다.
const savedData = ({ warnings, confirmationSms, ...appointment }: AppointmentSaved) =>
  (confirmationSms ? { appointment, warnings, confirmationSms } : { appointment, warnings });

// 계약 #42 예약 등록·상세·변경(상태 변경 포함). 매장은 세션으로 정한다(ADR-0009).
// Accept가 공통 미디어 타입이면 { success, data, error }로 감싼다. 아니면 지금 모양 그대로(목록은 #161대로 늘 공통 응답).
@Controller('api/appointments')
@UseGuards(ShopSessionGuard)
export class AppointmentM1Controller {
  constructor(private readonly database: DatabaseService, private readonly appointments: AppointmentM1Service) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseFilters(AppointmentListExceptionFilter)
  list(
    @OwnerShopId() shopId: string, @Query('from') from: unknown, @Query('to') to: unknown,
    @Query('cursor') cursor?: string | string[], @Query('limit') limit?: string | string[], @Query('revertible') revertible?: unknown,
    @Query('includeUnlinked') includeUnlinked?: unknown,
  ): Promise<CalendarReadAppointmentListResponse | RevertibleAppointmentListResponse> {
    return this.database.withShopSnapshot(shopId, (client) => this.appointments.list(client, shopId, { from, to, revertible, cursor, limit, includeUnlinked }));
  }

  @JsonRepresentation(savedData)
  @Post()
  create(
    @OwnerShopId() shopId: string, @Body() body: unknown, @ManualSource() source: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentSaved> {
    return idempotentWrite(this.database, shopId, request, response, 201,
      (client) => this.appointments.create(client, shopId, body, source));
  }

  /** 저장 전 경고 미리 보기(설계 12 D4) — 쓰지 않으므로 Idempotency-Key 없음. 200 { warnings }. */
  @JsonRepresentation()
  @Post('preview-warnings')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  previewWarnings(@OwnerShopId() shopId: string, @Body() body: unknown): Promise<{ warnings: BookingWarning[] }> {
    return this.database.withShop(shopId, (client) => this.appointments.previewWarnings(client, shopId, body));
  }

  @JsonRepresentation((appointment: CalendarReadAppointment) => ({ appointment }))
  @Get(':appointmentId')
  @Header('Cache-Control', 'no-store')
  find(@OwnerShopId() shopId: string, @Param('appointmentId') id: string,
    @Query('includeUnlinked') includeUnlinked?: unknown): Promise<CalendarReadAppointment> {
    return this.database.withShop(shopId, (client) => this.appointments.findForCalendar(client, shopId, id, includeUnlinked));
  }

  @JsonRepresentation(savedData)
  @Patch(':appointmentId')
  update(
    @OwnerShopId() shopId: string, @Param('appointmentId') id: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<AppointmentSaved> {
    const changesStatus = body !== null && typeof body === 'object' && Object.hasOwn(body, 'status');
    // status voided(24시간 되돌리기)를 연다(설계 24 §7 J6). 안 나간 문자는 settleBookingSmsOnRevert가 같은 트랜잭션에서 취소하고,
    // 발송 워커는 선점 때 예약이 scheduled가 아니면 보내지 않고 취소한다(sms-dispatch.ts validAppointment).
    return idempotentWrite(this.database, shopId, request, response, 200, (client) => changesStatus
      ? this.appointments.setStatus(client, shopId, id, body, { revert: { settleSms: settleBookingSmsOnRevert } })
      : this.appointments.update(client, shopId, id, body));
  }
}
