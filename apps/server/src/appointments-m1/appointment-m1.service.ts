import type {
  Appointment, CalendarReadAppointment, CalendarReadAppointmentListResponse, AppointmentSaved, AppointmentStatus, AppointmentStatusPatch, BookingWarning,
  ConfirmationSmsPlan, CustomerAppointment, CustomerAppointmentListResponse, RevertibleAppointment, RevertibleAppointmentListResponse,
  UndoBlockedDetails, VisitDeduction,
} from '@bv/contracts';
import { changeStatus, OCCUPYING } from '@bv/scheduling/appointment-status';
import type { Closure, Interval, ShopHours } from '@bv/scheduling/booking';
import { appointmentWarnings, CLEANUP_RANGE, DURATION_RANGE, minutesWithin, occupancyOf, type OccupyingAppointment } from '@bv/scheduling/warnings';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { syncNaverTarget } from '../naver/naver-planner';
import { activeBlocksIn, blockedByOf } from '../calendar-blocks/block-queries';
import { ApiError } from '../common/api-error';
import { readCalendarRange } from '../common/calendar-range';
import { decodeTimestampCursor, parseLimit, toPage, type CursorPosition } from '../common/pagination';
import { lockShopWrites } from '../common/shop-lock';
import type { SourceChannel } from '../common/source-channel';
import { cancelPendingBookingChanges, planBookingChange, planBookingConfirmation } from '../sms/booking-confirmation';
import { cancelPreVisit } from '../sms/cancel-pre-visit';
import { syncPreVisit } from '../sms/pre-visit-sync';
import { dismissPendingCompletion, lockPendingCompletion, revertCompletedCycle } from '../completion/appointment-card';

// M1 예약 쓰기(BEA-176·160) — `crm.appointment`만 쓴다. 006 `crm.appointment`(옛 C-07 서비스, src/appointments)는
// 이행 합의 전까지 건드리지 않는다. 모든 함수는 DatabaseService.withShop 트랜잭션의 client를 받고,
// RLS와 별개로 쿼리마다 shop_id 조건을 쓴다(절대 규칙 5).
// S3 rev.3.1(§4.2): 웹 수동 저장은 겹침·차단·영업시간 밖·휴무를 거부하지 않고 warnings와 함께 저장한다.
// 판정은 @bv/scheduling/warnings, 저장 판정은 매장 쓰기 잠금(lockShopWrites) 안에서 최신 행으로 한다(절대 규칙 4).
// 미리 보기는 같은 계산(planCreate·planUpdate)을 잠금·쓰기 없이 돌린다.
@Injectable()
export class AppointmentM1Service {
  async find(client: PoolClient, shopId: string, id: string): Promise<Appointment> {
    if (!UUID.test(id)) throw appointmentNotFound();
    const { rows: [row] } = await client.query<ViewRow>(`${VIEW_SELECT} WHERE a.shop_id = $1 AND a.id = $2`, [shopId, id]);
    if (!row) throw appointmentNotFound();
    return (await withConflicts(client, shopId, [row]))[0]!;
  }

  async findForCalendar(client: PoolClient, shopId: string, id: string, includeUnlinked: unknown): Promise<CalendarReadAppointment> {
    if (!readIncludeUnlinked(includeUnlinked)) return this.find(client, shopId, id);
    if (!UUID.test(id)) throw appointmentNotFound();
    const { rows: [row] } = await client.query<ViewRow<string | null>>(
      `${CALENDAR_VIEW_SELECT} WHERE a.shop_id = $1 AND a.id = $2`, [shopId, id]);
    if (!row) throw appointmentNotFound();
    return (await withConflicts(client, shopId, [row]))[0]!;
  }

  async list(client: PoolClient, shopId: string, query: {
    from: unknown; to: unknown; revertible?: unknown; includeUnlinked?: unknown; cursor?: string | string[]; limit?: string | string[];
  }): Promise<CalendarReadAppointmentListResponse | RevertibleAppointmentListResponse> {
    const includeUnlinked = readIncludeUnlinked(query.includeUnlinked);
    if (query.revertible !== undefined) {
      if (includeUnlinked) throw invalid([{ field: 'includeUnlinked', code: 'NOT_ALLOWED' }]);
      return this.listRevertible(client, shopId, query);
    }
    const range = readCalendarRange(query.from, query.to);
    const limit = parseLimit(query.limit);
    const cursor = decodeTimestampCursor(query.cursor);
    const rows = await calendarRows(client, shopId, range, cursor, limit + 1, includeUnlinked);
    const { items, nextCursor } = toPage(rows, limit, (row) => ({ v: row.start_cursor, id: row.id }));
    return { success: true, data: { appointments: await withConflicts(client, shopId, items), nextCursor }, error: null };
  }

  /**
   * 이 고객의 예약(GET /api/customers/{id}/appointments). 이 매장 고객이 아니면(없거나 다른 매장, uuid 아님) 404.
   * upcoming: scheduled이고 시작이 지금 이후, 시작·id 오름차순 — 고객을 숨길 때 "예정 예약 N건"(정본 M6-R9·ST-M6-18).
   * past: 시작이 지금 이전(무효 제외), 시작·id 내림차순 + 예약마다 완료 카드 차감 — 방문 기록(M6-R13·M8-R7, ST-M6-22).
   */
  async listForCustomer(client: PoolClient, shopId: string, customerId: string, query: {
    when: unknown; cursor?: string | string[]; limit?: string | string[];
  }): Promise<CustomerAppointmentListResponse> {
    if (query.when === undefined) throw invalid([{ field: 'when', code: 'REQUIRED' }]);
    if (query.when !== 'upcoming' && query.when !== 'past') throw invalid([{ field: 'when', code: 'INVALID_VALUE' }]);
    const past = query.when === 'past';
    const limit = parseLimit(query.limit);
    const cursor = decodeTimestampCursor(query.cursor);
    if (!UUID.test(customerId)) throw customerNotFound();
    const { rowCount } = await client.query('SELECT 1 FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
    if (rowCount === 0) throw customerNotFound();
    const { rows } = await client.query<ViewRow & { start_cursor: string }>(
      past
        ? `${VIEW_SELECT}
            WHERE a.shop_id = $1 AND a.customer_id = $2 AND a.status <> 'voided' AND a.start_at <= clock_timestamp()
              AND ($3::timestamptz IS NULL OR (a.start_at, a.id) < ($3::timestamptz, $4::uuid))
            ORDER BY a.start_at DESC, a.id DESC LIMIT $5`
        : `${VIEW_SELECT}
            WHERE a.shop_id = $1 AND a.customer_id = $2 AND a.status = 'scheduled' AND a.start_at > clock_timestamp()
              AND ($3::timestamptz IS NULL OR (a.start_at, a.id) > ($3::timestamptz, $4::uuid))
            ORDER BY a.start_at, a.id LIMIT $5`,
      [shopId, customerId, cursor?.v ?? null, cursor?.id ?? null, limit + 1]);
    const { items, nextCursor } = toPage(rows, limit, (row) => ({ v: row.start_cursor, id: row.id }));
    const appointments: CustomerAppointment[] = await withConflicts(client, shopId, items);
    if (past) {
      const byAppointment = await visitDeductions(client, shopId, customerId, appointments.map((a) => a.id));
      for (const a of appointments) a.deductions = byAppointment.get(a.id) ?? [];
    }
    return { success: true, data: { appointments, nextCursor }, error: null };
  }

  /**
   * 지금 되돌릴 수 있는 예약(GET ?revertible=true, 설계 24 §5). 판정은 setStatus voided와 같은 REVERT_STATE다.
   * 기한 내림차순·id 오름차순. 기간 조회 칸(from·to)과 함께 보내면 422.
   */
  async listRevertible(client: PoolClient, shopId: string, query: {
    from: unknown; to: unknown; revertible?: unknown; cursor?: string | string[]; limit?: string | string[];
  }): Promise<RevertibleAppointmentListResponse> {
    const errors: FieldError[] = [];
    if (query.revertible !== 'true') errors.push({ field: 'revertible', code: 'INVALID_VALUE' });
    for (const field of ['from', 'to'] as const) if (query[field] !== undefined) errors.push({ field, code: 'NOT_ALLOWED' });
    if (errors.length > 0) throw invalid(errors);
    const limit = parseLimit(query.limit);
    const cursor = decodeTimestampCursor(query.cursor);
    const { rows } = await client.query<ViewRow & { until_cursor: string; revertible_until: Date }>(
      `SELECT * FROM (SELECT ${VIEW_COLUMNS}, c.name AS customer_name ${REVERT_COLUMNS} ${VIEW_FROM} ${REVERT_JOIN}
        WHERE a.shop_id = $1 AND a.revertible_until > clock_timestamp()) v
        WHERE v.state = 'ok'
          AND ($2::timestamptz IS NULL OR v.revertible_until < $2::timestamptz OR (v.revertible_until = $2::timestamptz AND v.id > $3::uuid))
        ORDER BY v.revertible_until DESC, v.id LIMIT $4`,
      [shopId, cursor?.v ?? null, cursor?.id ?? null, limit + 1]);
    const { items, nextCursor } = toPage(rows, limit, (row) => ({ v: row.until_cursor, id: row.id }));
    const appointments = await withConflicts(client, shopId, items);
    return {
      success: true,
      data: {
        appointments: appointments.map((a, i): RevertibleAppointment => ({ ...a, revertibleUntil: items[i]!.revertible_until.toISOString() })),
        nextCursor,
      },
      error: null,
    };
  }

  /**
   * 상태 바꾸기·정정(#42 PUT …/status, 설계 04 보강 §예약 취소와 상태 API). 판정은 @bv/scheduling changeStatus(결정 S5).
   * 취소를 되살리면 예약·차단 겹침을 warnings로 알리고 저장한다(설계 12 §3). 영업시간·휴무는 보지 않는다(Q2).
   * 예정 예약을 닫으면 같은 트랜잭션에서 미승인 완료 카드를 해제한다.
   *
   * 24시간 되돌리기(status voided, 설계 24 D5): options.revert를 넘긴 호출만 받는다(아니면 422 status INVALID_STATUS).
   * 잠금 안에서 version → 이미 voided(NO_CHANGE) → UNDO_BLOCKED(NOT_REVERTIBLE → TARGET_CHANGED → EXPIRED) 순서로 본다.
   * 문자 정리는 revert.settleSms(주드 S05·S06 몫)가 같은 트랜잭션에서 하고 경고를 돌려준다. 열려면 이 함수를 꼭 넘긴다.
   * 안 나간 문자는 취소하고, 확정·사전 안내 중 한 통이라도 나갔으면 취소 문자 카드 한 장(D-143), 만료는 원래 예약 시각(D-144).
   * PATCH 컨트롤러가 settleBookingSmsOnRevert(sms/booking-revert-sms.ts)를 넘겨 연다(설계 24 §7 J6). 다른 호출(AI 등)은 넘기지 않는다.
   */
  async setStatus(
    client: PoolClient, shopId: string, id: string, input: unknown,
    options: { revert?: { settleSms: SettleRevertSms } } = {},
  ): Promise<AppointmentSaved> {
    if (!UUID.test(id)) throw appointmentNotFound();
    const { version, status } = readStatusInput(input, options.revert !== undefined);
    const warnings = await this.applyStatus(client, shopId, id, version, status, options);
    return saved(await this.find(client, shopId, id), warnings);
  }

  /**
   * A8 네이버에서 끝난 취소 반영(N-R10). setStatus와 같은 전이·사전 안내 정리를 하되, 응답 모양(고객 있는 예약)을 만들지 않는다 —
   * 손님을 아직 못 정한 네이버 예약(customer_id 없음)도 취소할 수 있게.
   */
  async cancelFromNaver(client: PoolClient, shopId: string, id: string, version: number): Promise<void> {
    await this.applyStatus(client, shopId, id, version, 'cancelled', {});
  }

  /**
   * #297 나4 자동 반영 되돌리기(POST /api/undo/{id}). PATCH status voided와 같은 판정(UNDO_BLOCKED)·문자 정리(settleSms).
   * 응답 모양을 만들지 않아 손님을 못 정한 네이버 예약도 되돌린다.
   */
  async revertAutoApplied(client: PoolClient, shopId: string, id: string, version: number, settleSms: SettleRevertSms): Promise<BookingWarning[]> {
    return this.applyStatus(client, shopId, id, version, 'voided', { revert: { settleSms } });
  }

  private async applyStatus(
    client: PoolClient, shopId: string, id: string, version: number, status: AppointmentStatus,
    options: { revert?: { settleSms: SettleRevertSms } },
  ): Promise<BookingWarning[]> {
    await lockShopWrites(client, shopId);
    const cardId = status !== 'scheduled' ? await lockPendingCompletion(client, shopId, id) : undefined;
    const current = await loadCurrent(client, shopId, id, true);
    if (!current) throw appointmentNotFound();
    if (current.version !== version) throw versionConflict(current.version);
    const revert = status === 'voided';
    if (revert && current.status !== 'voided') await assertRevertible(client, shopId, id);
    const change = changeStatus(current.status, status, { undoOfTask: revert });
    if (!change.ok) {
      throw change.error === 'NO_CHANGE'
        ? new ApiError(409, 'NO_CHANGE', '이미 같은 상태입니다.')
        : new ApiError(409, 'INVALID_TRANSITION', '이 상태로 바꿀 수 없습니다.', { current: current.status });
    }
    const warnings = change.needsOverlapCheck
      ? await judge(client, shopId, toFields(current), { hours: false, overlap: true, excludeId: id }) : [];
    await client.query('UPDATE crm.appointment SET status = $3 WHERE shop_id = $1 AND id = $2', [shopId, id, status]);
    await syncNaverTarget(client, shopId, { kind: 'appointment', id }, { previousStart: current.start_at });
    if (cardId && current.status === 'scheduled') await dismissPendingCompletion(client, shopId, cardId, 'status_changed');
    // 관리 완료에서 벗어나면 승인 카드·회차·대기 사후 문자를 정산하고, 남은 차감·이미 나간 문자를 경고로 알린다(§5.3).
    if (current.status === 'completed') warnings.push(...await revertCompletedCycle(client, shopId, id));
    // 되돌리기: syncPreVisit보다 먼저(사유·id를 경고에 담게). 확정·사전 안내 중 한 통이라도 나갔으면 카드 한 장(D-143), 만료는 원래 예약 시각(D-144).
    if (revert && options.revert) warnings.push(...await options.revert.settleSms(client, shopId, id));
    // 사전 안내는 완료면 취소, 그 밖(되돌리기 포함)이면 지금 상태로 다시 맞춘다(#135, §5.3-3).
    if (status !== 'completed') await syncPreVisit(client, shopId, id);
    else await cancelPreVisit(client, shopId, id);
    return warnings;
  }

  /**
   * source는 서버가 정한 출처(M12-R8, 설계 22 D8). 만든 뒤에는 바꾸지 않는다(D3).
   * revertible: 카드 수락·바로 반영 경로만 켠다 — 등록 때 DB 시각 + 24시간을 되돌리기 기한으로 남긴다(D-118, 설계 24 D4).
   * autoAppliedContactId: 수락 없이 넣는 바로 반영(M11)의 근거 연락. auto_applied_at을 함께 채운다 — 출처·고객·되돌리기 조건은 DB가 지킨다(059·067).
   * 본문에 sendConfirmation이 있으면(손 입력, M7-F2·D-34) 같은 트랜잭션에서 등록 확정 문자를 잡거나 건너뛴 이유를 남긴다.
   * 사전 안내를 먼저 맞춰야 "사전 안내가 30분 안에 나감"(M7-R4)을 본다. 카드 수락 경로는 본문 없이 엔진을 직접 부른다.
   * ASSUMPTION: 본문에 sendConfirmation이 없으면 확정 문자를 만들지 않는다 — 스위치를 모르는 옛 화면·앱이 갑자기 문자를 보내지 않게.
   */
  async create(
    client: PoolClient, shopId: string, input: unknown, source: SourceChannel, aiAppliedAt: Date | null = null,
    options: { revertible?: boolean; autoAppliedContactId?: string } = {},
  ): Promise<AppointmentSaved> {
    const { values, sendConfirmation } = readInput(input, 'create');
    // 업무 조회 전에 매장 쓰기 잠금 — 차단 등록과 순서를 맞춘다(Q3). 이후 조회는 먼저 커밋된 예약·차단을 본다.
    await lockShopWrites(client, shopId);
    const { next, warnings } = await planCreate(client, shopId, values);
    // 메뉴 이름은 저장 시점의 이름을 남긴다(menu_name_snapshot, 015) — 메뉴 이름이 나중에 바뀌어도 예약 쪽은 그대로.
    const { rows: [row] } = await client.query<{ id: string }>(
      `INSERT INTO crm.appointment
         (shop_id, customer_id, menu_id, staff_id, start_at, duration_min, cleanup_min, memo, menu_name_snapshot, created_source,
          revertible_until, auto_applied_at, auto_applied_contact_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT m.name FROM crm.menu m WHERE m.shop_id = $1 AND m.id = $3), $9,
               CASE WHEN $10::boolean THEN clock_timestamp() + interval '24 hours' END,
               CASE WHEN $11::uuid IS NOT NULL THEN clock_timestamp() END, $11::uuid)
       RETURNING id`,
      [shopId, next.customerId, next.menuId, next.staffId, next.start, next.durationMin, next.cleanupMin, next.memo, source,
        options.revertible === true, options.autoAppliedContactId ?? null]);
    await syncPreVisit(client, shopId, row!.id, aiAppliedAt);
    await syncNaverTarget(client, shopId, { kind: 'appointment', id: row!.id });
    const confirmationSms = sendConfirmation === null ? undefined
      : await planBookingConfirmation(client, shopId, row!.id, { send: sendConfirmation, aiAppliedAt });
    return saved(await this.find(client, shopId, row!.id), warnings, confirmationSms);
  }

  /**
   * A8 네이버 확정 자동 등록(N-R4·N-R6·N-R8, 059). 고객 없이 알림 속 이름(guest_name)만 가진 예약을 넣는다.
   * 손 입력과 같은 매장 쓰기 잠금·겹침 판정. 예약·차단과 겹치면 넣지 않는다(→ 카드). 영업시간 밖·휴무는 넣고 경고(DEC-212).
   * 확정 문자·사전 안내는 없다(N-R7 — 손님이 정해져 번호가 생길 때 잡는다). 24시간 되돌리기(N-R8).
   * 같은 열쇠의 살아 있는 예약이 있으면 넣지 않는다(059 UNIQUE, 겹침 판정보다 먼저).
   */
  async createNaverGuest(
    client: PoolClient, shopId: string,
    input: { start: Date; durationMin: number; menuId: string | null; guestName: string; bookingKey: Buffer; contactId: string },
  ): Promise<{ status: 'created'; id: string; warnings: BookingWarning[] } | { status: 'duplicate' | 'overlap' | 'staff_required' }> {
    await lockShopWrites(client, shopId);
    const { rowCount: dup } = await client.query(`
      SELECT 1 FROM crm.appointment WHERE shop_id = $1 AND naver_booking_key = $2 AND status NOT IN ('voided', 'cancelled')`,
    [shopId, input.bookingKey]);
    if (dup) return { status: 'duplicate' };
    const { rows: [shop] } = await client.query<{ require_staff_selection: boolean }>(
      'SELECT require_staff_selection FROM crm.shop WHERE id = $1', [shopId]);
    if (shop?.require_staff_selection) return { status: 'staff_required' };
    const next: Fields = { customerId: '', menuId: input.menuId, staffId: null, start: input.start, durationMin: input.durationMin, cleanupMin: 0, memo: null };
    const warnings = await judge(client, shopId, next, { hours: true, overlap: true });
    if (warnings.some((w) => w.code === 'OVERLAP_APPOINTMENT' || w.code === 'OVERLAP_BLOCK')) return { status: 'overlap' };
    const { rows: [row] } = await client.query<{ id: string }>(
      `INSERT INTO crm.appointment
         (shop_id, customer_id, menu_id, staff_id, start_at, duration_min, cleanup_min, memo, menu_name_snapshot, created_source,
          revertible_until, naver_booking_key, auto_applied_at, auto_applied_contact_id, guest_name)
       VALUES ($1, NULL, $2, NULL, $3, $4, 0, NULL, (SELECT m.name FROM crm.menu m WHERE m.shop_id = $1 AND m.id = $2), 'naver',
               clock_timestamp() + interval '24 hours', $5, clock_timestamp(), $6, $7)
       RETURNING id`,
      [shopId, input.menuId, input.start, input.durationMin, input.bookingKey, input.contactId, input.guestName]);
    return { status: 'created', id: row!.id, warnings };
  }

  /**
   * 일반 수정은 보낸 필드만 바꾼다. 상태 변경은 setStatus에서 처리한다.
   * 예정 예약의 시작 시각을 옮기고 본문에 sendConfirmation이 있으면 같은 트랜잭션에서 변경 확정 문자를 잡는다(D-79, M7-R10).
   * 시각이 그대로면(메모·담당자·시술 시간만) 문자도 응답 칸도 없다.
   */
  async update(client: PoolClient, shopId: string, id: string, input: unknown, aiAppliedAt: Date | null = null): Promise<AppointmentSaved> {
    if (!UUID.test(id)) throw appointmentNotFound();
    const { values, version, sendConfirmation } = readInput(input, 'patch');
    await lockShopWrites(client, shopId);
    const cardId = COMPLETION_FIELDS.some((field) => values[field] !== undefined)
      ? await lockPendingCompletion(client, shopId, id) : undefined;
    const current = await loadCurrent(client, shopId, id, true);
    if (!current) throw appointmentNotFound();
    if (current.version !== version) throw versionConflict(current.version);
    const { after, changed, warnings } = await planUpdate(client, shopId, id, current, values);
    let confirmationSms: ConfirmationSmsPlan | undefined;
    if (changed.length > 0) {
      const columns = changed.map((k, i) => `${COLUMN[k]} = $${i + 3}`);
      if (changed.includes('menuId')) {
        columns.push(`menu_name_snapshot = (SELECT m.name FROM crm.menu m WHERE m.shop_id = $1 AND m.id = $${changed.indexOf('menuId') + 3})`);
      }
      await client.query(
        `UPDATE crm.appointment SET ${columns.join(', ')} WHERE shop_id = $1 AND id = $2`,
        [shopId, id, ...changed.map((k) => after[k])]);
      await syncNaverTarget(client, shopId, { kind: 'appointment', id }, { previousStart: current.start_at });
      if (cardId && changed.some((field) => COMPLETION_FIELDS.includes(field))) {
        await dismissPendingCompletion(client, shopId, cardId, 'rescheduled');
      }
      if (current.status === 'scheduled' && changed.some((field) => field === 'start' || field === 'customerId' || field === 'menuId')) {
        await syncPreVisit(client, shopId, id, aiAppliedAt);
        if (changed.includes('start')) {
          const { rows: [previouslySent] } = await client.query(`
            SELECT 1 FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2
              AND kind = 'pre_visit_auto' AND status = 'sent' AND appointment_start_at <> $3 LIMIT 1`,
          [shopId, id, after.start]);
          if (previouslySent) warnings.push({ code: 'PRE_VISIT_ALREADY_SENT', relatedIds: [] });
          await cancelPendingBookingChanges(client, shopId, id);
          // 사전 안내를 새 시각으로 맞춘 뒤라 "사전 안내가 30분 안에 나감"(M7-R4)을 새 시각으로 본다.
          if (sendConfirmation !== null) {
            confirmationSms = await planBookingChange(client, shopId, id, { send: sendConfirmation, aiAppliedAt });
          }
        }
      }
    }
    return saved(await this.find(client, shopId, id), warnings, confirmationSms);
  }

  /**
   * 저장 전 경고(설계 12 D4). 새 예약 또는 기존 예약 수정({appointmentId, version, 바꿀 필드}) — 저장과 같은 계산이다.
   * 읽기 전용: 잠금·멱등키·쓰기가 없다. 결과는 뒤이은 저장 시점까지 보장되지 않는다(저장 응답의 warnings가 최종).
   * ASSUMPTION: 본문의 appointmentId가 이 매장에 없으면 다른 본문 id처럼 422 appointmentId NOT_FOUND(주드 11/26 규칙 — 본문 id는 422).
   */
  async previewWarnings(client: PoolClient, shopId: string, input: unknown): Promise<{ warnings: BookingWarning[] }> {
    const edit = input !== null && typeof input === 'object' && !Array.isArray(input) && 'appointmentId' in input;
    if (!edit) return { warnings: (await planCreate(client, shopId, readInput(input, 'preview-new').values)).warnings };
    const { values, version, appointmentId } = readInput(input, 'preview-edit');
    const current = await loadCurrent(client, shopId, appointmentId!, false);
    if (!current) throw invalid([{ field: 'appointmentId', code: 'NOT_FOUND' }]);
    if (current.version !== version) throw versionConflict(current.version);
    return { warnings: (await planUpdate(client, shopId, appointmentId!, current, values)).warnings };
  }
}

/** 새 예약: 참조·담당자 필수 확인 → 경고. 저장(create)과 미리 보기가 함께 쓴다. */
async function planCreate(client: PoolClient, shopId: string, values: Partial<Fields>): Promise<{ next: Fields; warnings: BookingWarning[] }> {
  const next = { menuId: null, staffId: null, cleanupMin: 0, memo: null, ...values } as Fields;
  await checkReferences(client, shopId, next);
  await requireStaff(client, shopId, next.staffId);
  return { next, warnings: await judge(client, shopId, next, { hours: true, overlap: true }) };
}

/** 기존 예약 수정: 보낸 값을 합치고, 바뀐 것만 확인 → 경고. 저장(update)과 미리 보기가 함께 쓴다. */
async function planUpdate(
  client: PoolClient, shopId: string, id: string, current: StoredRow, values: Partial<Fields>,
): Promise<{ after: Fields; changed: (keyof Fields)[]; warnings: BookingWarning[] }> {
  const before = toFields(current);
  const after: Fields = { ...before, ...values };
  const changed = (KEYS as readonly (keyof Fields)[]).filter((k) => (k === 'start'
    ? after.start.getTime() !== before.start.getTime() : after[k] !== before[k]));
  if (changed.length === 0) return { after, changed, warnings: [] };
  const has = (k: keyof Fields) => changed.includes(k);

  // D3: 바꾸는 참조만 확인한다 — 기존 예약의 비활성 고객·담당자는 그대로 둔 채 메모·시간을 고칠 수 있다.
  await checkReferences(client, shopId, {
    customerId: has('customerId') ? after.customerId : undefined,
    staffId: has('staffId') ? after.staffId : undefined,
    menuId: has('menuId') ? after.menuId : undefined,
  });
  // 설계 12 D3: 담당자 필수 설정은 시간·담당자 변경에만 적용 — 기존 미지정 예약의 메모 수정은 그대로 된다.
  const timeOrStaff = (['start', 'durationMin', 'cleanupMin', 'staffId'] as const).some(has);
  if (timeOrStaff) await requireStaff(client, shopId, after.staffId);
  // D2: 시술 시작이나 종료가 바뀌면 영업시간·휴무 재판정. Q1: 시작·시술·정리·담당자가 바뀌면 겹침·차단 재판정(점유 중인 상태만).
  // 메뉴·메모·고객만 바뀌면 판정하지 않는다(warnings = []). 겹침에서 자기 자신은 뺀다.
  const hours = has('start') || endOf(after) !== endOf(before);
  const overlap = OCCUPYING.has(current.status) && timeOrStaff;
  const warnings = hours || overlap ? await judge(client, shopId, after, { hours, overlap, excludeId: id }) : [];
  return { after, changed, warnings };
}

async function judge(
  client: PoolClient, shopId: string, next: Fields, check: { hours: boolean; overlap: boolean; excludeId?: string },
): Promise<BookingWarning[]> {
  const hours = check.hours ? await shopHours(client, shopId) : NO_HOURS;
  const slot = { staffId: next.staffId, start: next.start, durationMin: next.durationMin, cleanupMin: next.cleanupMin };
  const occupied = occupancyOf(slot);
  // 점유 구간에 걸리는 예약·활성 차단을 담당자 구분 없이 읽고, 담당자 조건(미지정은 누구와도)은 순수 함수가 거른다.
  const existing = check.overlap ? await occupyingRows(client, shopId, occupied, check.excludeId) : [];
  const blocks = check.overlap ? await activeBlocksIn(client, shopId, occupied) : [];
  return appointmentWarnings(slot, hours, existing, blocks, { excludeId: check.excludeId, skipHoursCheck: !check.hours });
}

/** 아직 저장하지 않은 예약 칸(S05 예약 카드)의 겹침·영업시간 경고. 손 입력 저장과 같은 판정이다. */
export function slotWarnings(
  client: PoolClient, shopId: string, slot: { start: Date; durationMin: number; staffId: string | null; cleanupMin: number },
): Promise<BookingWarning[]> {
  return judge(client, shopId, { customerId: '', menuId: null, memo: null, ...slot }, { hours: true, overlap: true });
}

const NO_HOURS: ShopHours = { businessHours: null, closures: [] };

/** 담당자 필수 설정(shop.require_staff_selection)이 켜졌는데 미지정이면 422 staffId REQUIRED. */
async function requireStaff(client: PoolClient, shopId: string, staffId: string | null): Promise<void> {
  if (staffId !== null) return;
  const { rows: [settings] } = await client.query<{ require_staff_selection: boolean }>(
    'SELECT require_staff_selection FROM crm.shop WHERE id = $1', [shopId]);
  if (settings?.require_staff_selection) {
    throw new ApiError(422, 'VALIDATION_FAILED', '담당자를 선택해 주세요.', { fields: [{ field: 'staffId', code: 'REQUIRED' }] });
  }
}

async function loadCurrent(client: PoolClient, shopId: string, id: string, forUpdate: boolean): Promise<StoredRow | undefined> {
  const { rows: [row] } = await client.query<StoredRow>(
    `SELECT customer_id, menu_id, staff_id, start_at, duration_min, cleanup_min, memo, status, version
       FROM crm.appointment WHERE shop_id = $1 AND id = $2${forUpdate ? ' FOR UPDATE' : ''}`, [shopId, id]);
  return row;
}

async function occupyingRows(
  client: PoolClient, shopId: string, occupied: Interval, excludeId: string | undefined,
): Promise<OccupyingAppointment[]> {
  const { rows } = await client.query<{ id: string; staff_id: string | null; status: AppointmentStatus; start: Date; end: Date }>(
    `SELECT id, staff_id, status, lower(occupied) AS start, upper(occupied) AS "end" FROM crm.appointment
      WHERE shop_id = $1 AND status NOT IN ('cancelled', 'voided')
        AND occupied && tstzrange($2, $3, '[)') AND id IS DISTINCT FROM $4::uuid
      ORDER BY start_at, id`,
    [shopId, occupied.start, occupied.end, excludeId ?? null]);
  return rows.map((r) => ({ id: r.id, staffId: r.staff_id, status: r.status, occupied: { start: r.start, end: r.end } }));
}

async function shopHours(client: PoolClient, shopId: string): Promise<ShopHours> {
  const { rows: [settings] } = await client.query<{ business_hours: ShopHours['businessHours'] }>(
    'SELECT business_hours FROM crm.shop WHERE id = $1', [shopId]);
  const { rows } = await client.query<{ kind: string; weekday: number | null; start_date: string | null; end_date: string | null }>(
    'SELECT kind, weekday, start_date::text AS start_date, end_date::text AS end_date FROM crm.shop_closure WHERE shop_id = $1', [shopId]);
  const closures = rows.map((r) => (r.kind === 'weekly'
    ? { kind: 'weekly', weekday: r.weekday } : { kind: r.kind, startDate: r.start_date, endDate: r.end_date }) as Closure);
  return { businessHours: settings?.business_hours ?? null, closures };
}

/** 고객·담당자·메뉴가 이 매장 것인지. 다른 매장 id는 "없음"과 같은 답을 준다(존재 여부를 숨김). */
async function checkReferences(
  client: PoolClient, shopId: string, refs: { customerId?: string; staffId?: string | null; menuId?: string | null },
): Promise<void> {
  const errors: FieldError[] = [];
  // ASSUMPTION: 비활성 고객·담당자는 새 예약이나 그 참조를 바꾸는 요청에서 거부한다(설계 D3, PM 답변 전).
  // 메뉴의 활성 여부는 결정이 없어 소속만 확인한다.
  for (const [field, table, ref] of [['customerId', 'customer', refs.customerId], ['staffId', 'staff', refs.staffId], ['menuId', 'menu', refs.menuId]] as const) {
    if (!ref) continue;
    const { rows: [row] } = await client.query<{ active: boolean }>(`SELECT active FROM crm.${table} WHERE shop_id = $1 AND id = $2`, [shopId, ref]);
    if (!row) errors.push({ field, code: 'NOT_FOUND' });
    else if (!row.active && field !== 'menuId') errors.push({ field, code: 'INACTIVE' });
  }
  if (errors.length > 0) throw invalid(errors);
}

// ── 입력 ──
const KEYS = ['customerId', 'menuId', 'staffId', 'start', 'durationMin', 'cleanupMin', 'memo'] as const;
type Fields = {
  customerId: string; menuId: string | null; staffId: string | null; start: Date; durationMin: number; cleanupMin: number; memo: string | null;
};
const COMPLETION_FIELDS: readonly (keyof Fields)[] = ['customerId', 'start', 'durationMin', 'menuId', 'staffId'];
const COLUMN: Record<keyof Fields, string> = {
  customerId: 'customer_id', menuId: 'menu_id', staffId: 'staff_id', start: 'start_at',
  durationMin: 'duration_min', cleanupMin: 'cleanup_min', memo: 'memo',
};
// prepMin은 S3 전환 기간의 옛 이름(= cleanupMin). 웹 전환(③)·배포 뒤 지운다.
const BODY_FIELDS = ['customerId', 'menuId', 'staffId', 'startAt', 'durationMin', 'cleanupMin', 'prepMin', 'memo'];
export type FieldError = { field: string; code: string };
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 시각은 offset을 꼭 붙인다(계약: ISO-8601+offset). offset 없는 시각은 서버 시간대에 따라 뜻이 달라진다.
const ISO = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

// preview-new: 새 예약 미리 보기 — 등록과 같지만 customerId는 선택(고객을 고르기 전에도 폼이 부른다, 옵마 11/27 결정).
// 겹침·차단·영업시간·휴무 판정에 고객은 쓰지 않는다. 보내면 등록과 같이 형식·소속을 검사한다.
type InputMode = 'create' | 'preview-new' | 'patch' | 'preview-edit';

function readInput(input: unknown, mode: InputMode): {
  values: Partial<Fields>; version: number | null; appointmentId: string | null; sendConfirmation: boolean | null;
} {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid([{ field: '', code: 'INVALID_SHAPE' }]);
  const body = input as Record<string, unknown>;
  const errors: FieldError[] = [];
  const values: Partial<Fields> = {};
  const create = mode === 'create' || mode === 'preview-new';
  const given = (k: string) => body[k] !== undefined;
  const need = (k: string) => { if (create) errors.push({ field: k, code: 'REQUIRED' }); };
  // sendConfirmation: 원장의 확정 문자 스위치(D-34 등록, D-79 시간 옮기기). 저장에만 받고 미리 보기에는 없다.
  const extra = mode === 'patch' ? ['version', 'sendConfirmation'] : mode === 'create' ? ['sendConfirmation']
    : mode === 'preview-edit' ? ['version', 'appointmentId'] : [];
  // 상태(status) 등 모르는 칸은 조용히 무시하지 않고 거부한다 — 바뀐 줄 알고 넘어가지 않게.
  for (const k of Object.keys(body)) if (!BODY_FIELDS.includes(k) && !extra.includes(k)) errors.push({ field: k, code: 'UNKNOWN_FIELD' });

  if (!given('customerId')) { if (mode === 'create') need('customerId'); }
  else if (typeof body.customerId === 'string' && UUID.test(body.customerId)) values.customerId = body.customerId.toLowerCase();
  else errors.push({ field: 'customerId', code: 'INVALID_ID' });
  // 메뉴·담당자: null은 비우기(담당자 미지정). 등록에서 생략하면 null, 수정에서 생략하면 그대로.
  for (const k of ['menuId', 'staffId'] as const) {
    if (!given(k)) continue;
    const v = body[k];
    if (v === null) values[k] = null;
    else if (typeof v === 'string' && UUID.test(v)) values[k] = v.toLowerCase();
    else errors.push({ field: k, code: 'INVALID_ID' });
  }
  if (!given('startAt')) need('startAt');
  else {
    const start = parseInstant(body.startAt);
    if (start) values.start = start;
    else errors.push({ field: 'startAt', code: 'INVALID_DATETIME' });
  }
  // 분 단위 정수. 시술 5~600, 정리 0~180(rev.3.1, DB CHECK 015와 같음). 정리는 새 이름과 옛 이름 중 하나만 받는다.
  if (given('cleanupMin') && given('prepMin')) errors.push({ field: 'prepMin', code: 'DUPLICATE_FIELD' });
  const cleanupKey = given('prepMin') ? 'prepMin' : 'cleanupMin';
  for (const [k, field, range] of [['durationMin', 'durationMin', DURATION_RANGE], [cleanupKey, 'cleanupMin', CLEANUP_RANGE]] as const) {
    const v = body[k];
    if (!given(k)) { if (k === 'durationMin') need(k); }
    else if (typeof v === 'number' && minutesWithin(v, range)) values[field] = v;
    else errors.push({ field: k, code: 'INVALID_MINUTES' });
  }
  if (given('memo')) {
    const v = body.memo;
    if (v === null || typeof v === 'string') values.memo = typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
    else errors.push({ field: 'memo', code: 'INVALID_TYPE' });
  }
  let version: number | null = null;
  if (!create) {
    const v = body.version;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) version = v;
    else errors.push({ field: 'version', code: v === undefined ? 'REQUIRED' : 'INVALID_VERSION' });
  }
  let appointmentId: string | null = null;
  if (mode === 'preview-edit') {
    const v = body.appointmentId;
    if (typeof v === 'string' && UUID.test(v)) appointmentId = v.toLowerCase();
    else errors.push({ field: 'appointmentId', code: 'INVALID_ID' });
  }
  let sendConfirmation: boolean | null = null;
  if (given('sendConfirmation') && extra.includes('sendConfirmation')) {
    if (typeof body.sendConfirmation === 'boolean') sendConfirmation = body.sendConfirmation;
    else errors.push({ field: 'sendConfirmation', code: 'INVALID_TYPE' });
  }
  if (errors.length > 0) throw invalid(errors);
  return { values, version, appointmentId, sendConfirmation };
}

export function parseInstant(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const m = ISO.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // 2026-02-30처럼 없는 날짜는 JS Date가 다음 달로 넘겨 버리므로 직접 거른다.
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

const SETTABLE: readonly AppointmentStatusPatch['status'][] = ['scheduled', 'completed', 'cancelled', 'no_show'];

function readStatusInput(input: unknown, allowRevert: boolean): AppointmentStatusPatch {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid([{ field: '', code: 'INVALID_SHAPE' }]);
  const body = input as Record<string, unknown>;
  const errors: FieldError[] = [];
  for (const k of Object.keys(body)) if (k !== 'version' && k !== 'status') errors.push({ field: k, code: 'UNKNOWN_FIELD' });
  const { version, status } = body;
  if (!(typeof version === 'number' && Number.isInteger(version) && version >= 1)) {
    errors.push({ field: 'version', code: version === undefined ? 'REQUIRED' : 'INVALID_VERSION' });
  }
  // 무효(voided)는 24시간 되돌리기 전용이라 options.revert를 넘긴 호출만 고를 수 있다(설계 24 D5).
  const next = [...SETTABLE, ...(allowRevert ? ['voided' as const] : [])].find((candidate) => candidate === status);
  if (!next) {
    errors.push({ field: 'status', code: status === undefined ? 'REQUIRED' : 'INVALID_STATUS' });
  }
  if (errors.length > 0) throw invalid(errors);
  return { version: version as number, status: next! };
}

// ── 24시간 되돌리기 판정(설계 24 D3-B·D4) ──
/** 되돌리기 때 확정 문자 정리(주드 J2). 같은 트랜잭션에서 부르고, 응답에 실을 경고를 돌려준다. */
export type SettleRevertSms = (client: PoolClient, shopId: string, appointmentId: string) => Promise<BookingWarning[]>;

// 등록 스냅샷 = 예약 이력(053 event_log appointment_history)의 version 1 detail.after(그 행의 칸 이름을 키로 쓰는 jsonb).
// 손님·시작·시술 시간·정리 시간·담당자 다섯 칸과 상태만 본다. 메뉴·메모는 막지 않는다(D3-B).
// 메뉴·메모만 고친 예약은 되돌릴 수 있다(D-145).
// 상태가 한 번이라도 바뀌었으면(이력 status_changed) 지금 scheduled여도 막는다 — 완료 → 예정으로 바로잡은 예약은
// 차감이 남아 있을 수 있어(revertCompletedCycle은 차감을 지우지 않음) 되돌리면 예약만 사라지고 차감은 남는다.
// D-145의 "예약 상태가 바뀐 때"를 "한 번이라도 바뀜"으로 읽는다(완료를 거치면 차감이 남기 때문). 취소했다가 되살린 예약도 막힌다.

const REVERT_JOIN = `LEFT JOIN LATERAL (
    SELECT e.detail->'after' AS after_change FROM crm.event_log e
     WHERE e.shop_id = a.shop_id AND e.event_type = 'appointment_history' AND e.target_id = a.id
       AND (e.detail->>'version')::integer = 1) first_event ON true`;
const REVERT_COLUMNS = `, a.revertible_until,
  to_char(a.revertible_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS until_cursor,
  CASE
    WHEN a.revertible_until IS NULL THEN 'NOT_REVERTIBLE'
    WHEN a.status <> 'scheduled' OR first_event.after_change IS NULL
      OR (first_event.after_change->>'customer_id')::uuid IS DISTINCT FROM a.customer_id
      OR (first_event.after_change->>'start_at')::timestamptz IS DISTINCT FROM a.start_at
      OR (first_event.after_change->>'duration_min')::integer IS DISTINCT FROM a.duration_min
      OR (first_event.after_change->>'cleanup_min')::integer IS DISTINCT FROM a.cleanup_min
      OR (first_event.after_change->>'staff_id')::uuid IS DISTINCT FROM a.staff_id
      OR EXISTS (SELECT 1 FROM crm.event_log e
                  WHERE e.shop_id = a.shop_id AND e.event_type = 'appointment_history' AND e.target_id = a.id
                    AND e.result_code = 'status_changed') THEN 'TARGET_CHANGED'
    WHEN clock_timestamp() >= a.revertible_until THEN 'EXPIRED'
    ELSE 'ok'
  END AS state`;

const UNDO_MESSAGE: Record<UndoBlockedDetails['reason'], string> = {
  NOT_REVERTIBLE: '되돌릴 수 있는 예약이 아니에요.',
  TARGET_CHANGED: '등록 뒤 손님·시각·시술·정리 시간·담당자·상태가 바뀌어 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
  EXPIRED: '등록 후 24시간이 지나 되돌릴 수 없어요. 캘린더에서 직접 고쳐 주세요.',
};

/** 잠금 안에서 부른다. 되돌릴 수 없으면 409 UNDO_BLOCKED(details.reason). */
async function assertRevertible(client: PoolClient, shopId: string, id: string): Promise<void> {
  const { rows: [row] } = await client.query<{ state: UndoBlockedDetails['reason'] | 'ok' }>(
    `SELECT a.id ${REVERT_COLUMNS} FROM crm.appointment a ${REVERT_JOIN} WHERE a.shop_id = $1 AND a.id = $2`, [shopId, id]);
  if (!row) throw appointmentNotFound();
  if (row.state === 'ok') return;
  const details: UndoBlockedDetails = { reason: row.state };
  throw new ApiError(409, 'UNDO_BLOCKED', UNDO_MESSAGE[row.state], { ...details });
}

// ── 출력·오류 ──
// 메뉴 이름은 예약에 저장한 스냅샷(015)이다 — 메뉴 이름이 나중에 바뀌어도 예약 카드는 그대로.
const VIEW_COLUMNS = `to_char(a.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_cursor,
              a.id, a.customer_id, a.menu_id, a.staff_id, a.start_at, a.duration_min, a.cleanup_min, a.memo, a.status,
              a.version, a.created_at, a.updated_at, a.menu_name_snapshot AS menu_name`;
const VIEW_FROM = `FROM crm.appointment a
         JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id`;
const VIEW_SELECT = `SELECT ${VIEW_COLUMNS}, c.name AS customer_name ${VIEW_FROM}`;
const CALENDAR_VIEW_SELECT = `SELECT ${VIEW_COLUMNS}, COALESCE(c.name, a.guest_name) AS customer_name
  FROM crm.appointment a LEFT JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id`;

function readIncludeUnlinked(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === 'true') return true;
  throw invalid([{ field: 'includeUnlinked', code: 'INVALID_VALUE' }]);
}

export function versionConflict(currentVersion: number): ApiError<'VERSION_CONFLICT'> {
  return new ApiError(409, 'VERSION_CONFLICT', '다른 곳에서 먼저 고쳤습니다. 새로 불러와 주세요.', { currentVersion });
}
interface StoredRow {
  customer_id: string; menu_id: string | null; staff_id: string | null; start_at: Date; duration_min: number; cleanup_min: number;
  memo: string | null; status: AppointmentStatus; version: number;
}
interface ViewRow<T extends string | null = string> extends Omit<StoredRow, 'customer_id'> { customer_id: T; id: string; created_at: Date; updated_at: Date; customer_name: string; menu_name: string | null }

async function calendarRows(
  client: PoolClient, shopId: string, range: { from: string; to: string },
  cursor: CursorPosition | null = null, limit: number | null = null, includeUnlinked = false,
) {
  const { rows } = await client.query<ViewRow<string | null> & { start_cursor: string }>(
    `${includeUnlinked ? CALENDAR_VIEW_SELECT : VIEW_SELECT}
      WHERE a.shop_id = $1
        AND a.occupied && tstzrange($2::date::timestamp AT TIME ZONE 'Asia/Seoul',
                                    ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Seoul', '[)')
        AND ($4::timestamptz IS NULL OR (a.start_at, a.id) > ($4::timestamptz, $5::uuid))
      ORDER BY a.start_at, a.id LIMIT $6`,
    [shopId, range.from, range.to, cursor?.v ?? null, cursor?.id ?? null, limit]);
  return rows;
}

function toFields(r: StoredRow): Fields {
  return {
    customerId: r.customer_id, menuId: r.menu_id, staffId: r.staff_id, start: r.start_at, durationMin: r.duration_min,
    cleanupMin: r.cleanup_min, memo: r.memo,
  };
}
function endOf(f: Fields): number {
  return f.start.getTime() + f.durationMin * 60_000;
}

/** 조회 행에 겹침 표시(차단 blockedBy·예약 overlappingAppointmentIds)를 붙인다 — 조회 시점 계산, 행에 저장하지 않는다(09 D5). */
async function withConflicts<T extends string | null>(client: PoolClient, shopId: string, rows: ViewRow<T>[]): Promise<(Omit<Appointment, 'customerId'> & { customerId: T })[]> {
  const ids = rows.map((r) => r.id);
  const [blockedBy, overlapping] = [await blockedByOf(client, shopId, ids), await overlappingOf(client, shopId, ids)];
  return rows.map((r) => toAppointment(r, blockedBy.get(r.id), overlapping.get(r.id)));
}

/** 예약 id → 점유가 겹치는 다른 점유 예약 id(같은 담당자 또는 한쪽 미지정, 시작·id 순). 취소·무효는 빈 배열. */
async function overlappingOf(client: PoolClient, shopId: string, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const { rows } = await client.query<{ appointment_id: string; other_id: string }>(
    `SELECT a.id AS appointment_id, o.id AS other_id
       FROM crm.appointment a
       JOIN crm.appointment o
         ON o.shop_id = a.shop_id AND o.id <> a.id AND o.status IN ('scheduled', 'completed', 'no_show')
        AND o.occupied && a.occupied AND (a.staff_id IS NULL OR o.staff_id IS NULL OR o.staff_id = a.staff_id)
      WHERE a.shop_id = $1 AND a.id = ANY($2::uuid[]) AND a.status IN ('scheduled', 'completed', 'no_show')
      ORDER BY o.start_at, o.id`, [shopId, ids]);
  for (const r of rows) out.set(r.appointment_id, [...(out.get(r.appointment_id) ?? []), r.other_id]);
  return out;
}

function toAppointment<T extends string | null>(r: ViewRow<T>, blockedBy: string[] = [], overlappingAppointmentIds: string[] = []): Omit<Appointment, 'customerId'> & { customerId: T } {
  return {
    id: r.id, customerId: r.customer_id, menuId: r.menu_id, staffId: r.staff_id, startAt: r.start_at.toISOString(),
    // prepMin은 S3 전환 기간의 옛 이름(= cleanupMin) — 웹 전환(③)·배포 뒤 지운다.
    durationMin: r.duration_min, cleanupMin: r.cleanup_min, prepMin: r.cleanup_min, memo: r.memo, status: r.status, version: r.version,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    customerName: r.customer_name, menuName: r.menu_name, blockedBy, overlappingAppointmentIds,
  };
}

function saved(appointment: Appointment, warnings: BookingWarning[], confirmationSms?: ConfirmationSmsPlan): AppointmentSaved {
  return confirmationSms ? { ...appointment, warnings, confirmationSms } : { ...appointment, warnings };
}

export function invalid(fields: FieldError[]): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '입력값을 확인해 주세요.', { fields });
}

function appointmentNotFound(): ApiError<'NOT_FOUND'> {
  return notFound('예약을 찾을 수 없습니다.');
}

/**
 * 방문 기록의 차감(M8-R7): 이 예약들의 완료 카드 차감 거래. 지움 표시한 거래는 뺀다(D-150, 지갑 이력과 같다).
 * cancelled = 24시간 되돌리기로 이 차감을 되돌린 차감취소 거래가 있다(M8-R18 — 방문 기록은 그대로 둔다).
 */
async function visitDeductions(client: PoolClient, shopId: string, customerId: string, appointmentIds: string[]): Promise<Map<string, VisitDeduction[]>> {
  const out = new Map<string, VisitDeduction[]>();
  if (appointmentIds.length === 0) return out;
  const { rows } = await client.query<{
    appointment_id: string; entry_id: string; unit_type: 'amount' | 'sessions'; pass_name: string | null; amount: number; cancelled: boolean;
  }>(
    `SELECT e.appointment_id, e.id AS entry_id, e.unit_type, p.name AS pass_name, -e.signed_delta AS amount,
            EXISTS (SELECT 1 FROM crm.wallet_entry c
                     WHERE c.shop_id = e.shop_id AND c.reverses_entry_id = e.id AND c.deleted_at IS NULL) AS cancelled
       FROM crm.wallet_entry e
       LEFT JOIN crm.customer_pass p ON p.shop_id = e.shop_id AND p.id = e.pass_id
      WHERE e.shop_id = $1 AND e.customer_id = $3 AND e.appointment_id = ANY($2::uuid[]) AND e.label = 'deduct' AND e.deleted_at IS NULL
      ORDER BY e.appointment_id, e.cycle_seq, e.id`,
    // 이 고객 지갑에서 빠진 차감만 — 완료 뒤 예약의 고객을 바꿔도 이전 고객의 차감이 따라오지 않는다(#269 리뷰).
    [shopId, appointmentIds, customerId]);
  for (const r of rows) {
    const list = out.get(r.appointment_id) ?? [];
    list.push({ entryId: r.entry_id, unitType: r.unit_type, passName: r.pass_name, amount: r.amount, cancelled: r.cancelled });
    out.set(r.appointment_id, list);
  }
  return out;
}

function customerNotFound(): ApiError<'NOT_FOUND'> {
  return notFound('고객을 찾을 수 없습니다.');
}

export function notFound(message: string): ApiError<'NOT_FOUND'> {
  return new ApiError(404, 'NOT_FOUND', message);
}
