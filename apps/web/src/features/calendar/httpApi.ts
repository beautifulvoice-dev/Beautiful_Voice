// 캘린더 창구의 실제 API 구현(#42 calendar·appointments·status, 서버 #55·#71). 화면은 CalendarApi만 안다.
// - 예약·담당자·차단·영업시간·휴무는 독립 조회한다.
// - 취소·무효는 그대로 받고 화면이 뺀다(04 D6). 화면에 남는 예약이 없는 비활성 담당자는 열을 만들지 않는다(04 D7).
// - 상태 바꾸기는 마지막으로 읽은(또는 방금 저장한) version을 보낸다 → 스낵바 되돌리기도 방금 저장한 version으로(04 §W2).
// - 관리 불가 시간(BEA-179 서버 #84): 넣기·고치기·지우기. 예약의 겹침은 서버가 준 blockedBy·overlappingAppointmentIds를 쓴다(설계 09 D5·12 §3).
// - rev.3.1: 예약 쓰기는 겹쳐도 저장되고 응답에 warnings가 온다. 정리 시간은 새 이름 cleanupMin으로만 보낸다.
// - 공통 응답({ success, data, error })을 Accept로 고른다. 예약 목록은 서버가 늘 감싸 보내므로(#161) 직접 data를 읽는다.
import type {
  CalendarReadAppointment,
  AppointmentPreviewResponse,
  CalendarReadAppointmentListResponse,
  AppointmentRules,
  AppointmentSaved,
  BusinessHoursBody,
  CalendarBlock as ContractBlock,
  Closure,
  Menu as ContractMenu,
  Page,
} from '@bv/contracts';
import { pageOf } from '@/features/customers/httpApi';
import { hoursData, rulesData } from '@/features/settings/httpApi';
import { randomKey } from '@/features/settings/useSaveAction';
import { HttpError, isRecord, listOf, NetworkError, resourceOf, sessionPath, type Http } from '@/lib/http';
import type { CalendarApi, CalendarReads, SavedAppointment, SaveReject, SaveResult } from './api';
import { visibleStaff, type CalendarAppointment, type CalendarBlock, type Menu, type Staff } from './model';
import { createHttpRevert } from './revertHttp';

const REJECTS: readonly string[] = ['INVALID_TRANSITION', 'NO_CHANGE', 'VERSION_CONFLICT', 'NOT_FOUND'] satisfies SaveReject[];

const toAppointment = (a: CalendarReadAppointment): CalendarAppointment => ({
  id: a.id,
  customerId: a.customerId,
  customerName: a.customerName,
  menuId: a.menuId ?? null,
  menuName: a.menuName,
  staffId: a.staffId ?? null,
  startAt: a.startAt,
  durationMin: a.durationMin,
  // 서버 ②는 전환 기간에 옛 이름도 함께 준다 — 새 이름이 없으면(② 전 서버) 옛 값을 쓴다.
  cleanupMin: a.cleanupMin ?? a.prepMin ?? 0,
  memo: a.memo ?? null,
  status: a.status,
  version: a.version,
  blockedBy: a.blockedBy ?? [],
  overlappingAppointmentIds: a.overlappingAppointmentIds ?? [],
});
const toSaved = (a: AppointmentSaved): SavedAppointment => ({
  ...toAppointment(a), warnings: a.warnings ?? [], ...(a.confirmationSms ? { confirmationSms: a.confirmationSms } : {}),
});

const toBlock = (b: ContractBlock): CalendarBlock => ({
  id: b.id, startAt: b.startAt, endAt: b.endAt, allStaff: b.allStaff, staffIds: b.staffIds, memo: b.memo ?? null, version: b.version,
});

// 공통 응답 data 확인 — 모양이 다르면 던져서 연결 실패(NetworkError)로 보인다(설정·고객과 같은 방식).
// 서버가 옛 JSON으로 답해도(전환 중) 같은 모양으로 읽게 지금 타입으로 되돌린다.
const appointmentData = resourceOf('appointment');
const blockData = resourceOf('calendarBlock');
const savedData = (data: unknown) => {
  const appointment = appointmentData(data);
  const warnings = isRecord(data) ? data.warnings : undefined;
  if (!Array.isArray(warnings)) throw new Error('공통 응답 data에 warnings가 없다');
  // 확정 문자 계획은 appointment 옆에 온다(스위치를 보낸 저장에만).
  const confirmationSms = isRecord(data) && isRecord(data.confirmationSms) ? data.confirmationSms : undefined;
  return { ...appointment, warnings, ...(confirmationSms ? { confirmationSms } : {}) };
};
const warningsData = (data: unknown) => {
  if (!isRecord(data) || !Array.isArray(data.warnings)) throw new Error('공통 응답 data에 warnings가 없다');
  return data;
};

/**
 * 서버 거절 → 저장 결과. 던지지 않는다 — 화면(W2·W3)이 저장 중 상태에서 멈추지 않게(#73 리뷰).
 * 응답을 못 받으면 NETWORK, 그 밖(500 등)은 FAILED(다시 시도할 수 있음).
 * 로그인 만료(401)는 lib/http가 로그인 화면으로 보낸다(RequireSession) — 여기서는 FAILED와 같다.
 */
function toReject(err: unknown): SaveResult<never> {
  const fail = (reason: SaveReject): SaveResult<never> => ({ ok: false, reason });
  if (err instanceof NetworkError) return fail('NETWORK');
  if (err instanceof HttpError && REJECTS.includes(err.code)) return fail(err.code as SaveReject);
  if (err instanceof HttpError && err.code === 'VALIDATION_FAILED') {
    const fields = Array.isArray(err.details.fields) ? (err.details.fields as { field?: string; code?: string }[]) : [];
    return fail(fields.some((f) => f.field === 'staffId' && f.code === 'REQUIRED') ? 'STAFF_REQUIRED' : 'INVALID_INPUT');
  }
  return fail('FAILED');
}

/** 화면 표시용 칸 — 바꾸기 요청에 싣지 않는다. */
const DISPLAY_ONLY = new Set(['customerName', 'customerPhone', 'menuName']);

export function createHttpCalendarApi(http: Http): CalendarApi {
  const path = sessionPath;
  async function list<T>(fetchPage: (cursor: string | null) => Promise<Page<T>>): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await fetchPage(cursor);
      items.push(...page.items);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Calendar cursor did not advance');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  /** 예약 id → 마지막으로 본 version. */
  const versions = new Map<string, number>();
  const remember = <T extends CalendarAppointment>(a: T): T => {
    if (a.version !== undefined) versions.set(a.id, Math.max(versions.get(a.id) ?? 0, a.version));
    return a;
  };
  const reads: CalendarReads = {
    async appointments(from, to) {
      const items = await list(async (cursor) => {
        const { data } = await http.get<CalendarReadAppointmentListResponse>(path('appointments'), { query: { from, to, cursor, limit: 100, includeUnlinked: true } });
        return { items: data.appointments, nextCursor: data.nextCursor };
      });
      return items.map(toAppointment).map(remember);
    },
    async blocks(from, to) {
      return (await list<ContractBlock>((cursor) =>
        http.get(path('calendar-blocks'), { envelope: pageOf('calendarBlocks'), query: { from, to, cursor, limit: 100 } }))).map(toBlock);
    },
    async staff() {
      const { items } = await http.get<{ items: Staff[] }>(path('staff'), { envelope: listOf('staff'), query: { includeInactive: true } });
      return items.map(({ id, name, active }) => ({ id, name, active }));
    },
    async businessHours() {
      // 2단계 모양(요일 배열 하나)과 1단계 모양(객체 + 요일 배열) 모두 hoursData가 요일 키 객체로 바꾼다(설정 화면과 같은 도우미).
      return (await http.get<BusinessHoursBody>(path('settings', 'business-hours'), { envelope: hoursData })).businessHours;
    },
    async closures() {
      return (await http.get<{ items: Closure[] }>(path('closures'), { envelope: listOf('closures') })).items;
    },
  };
  /** 같은 상태 요청(id·목표·version)을 응답 없이 다시 보내면 같은 키(설계 05 D5). */
  const statusKeys = new Map<string, string>();

  return {
    persistsAppointments: true,
    supportsBlocks: true,
    reads,
    async range(from, to) {
      const [appointments, blocks, staff, businessHours, closures] = await Promise.all([
        reads.appointments(from, to), reads.blocks(from, to).catch(() => []), reads.staff().catch(() => []),
        reads.businessHours().catch(() => null), reads.closures().catch(() => []),
      ]);
      return { staff: visibleStaff(staff, appointments), appointments, blocks, businessHours, closures };
    },
    async menus(): Promise<Menu[]> {
      const { items } = await http.get<{ items: ContractMenu[] }>(path('menus'), { envelope: listOf('menus') });
      return items.map((m) => ({
        id: m.id,
        name: m.name,
        // 안 정한 시간은 null 그대로 — W3가 지금 입력을 둔다(설계 06 D3).
        durationMin: m.defaultDurationMin,
        cleanupMin: m.defaultCleanupMin ?? m.defaultPrepMin ?? null,
      }));
    },
    async appointmentRules() {
      const r = await http.get<AppointmentRules>(path('settings', 'appointment-rules'), { envelope: rulesData });
      // 옛 서버는 ledgerMoveUntil을 주지 않는다 — 꺼짐으로 읽는다.
      return { requireStaffSelection: r.requireStaffSelection, ledgerMoveUntil: r.ledgerMoveUntil ?? null };
    },
    async previewWarnings(input) {
      // 읽기 전용이라 Idempotency-Key 없이 보낸다(계약 preview-warnings).
      const r = await http.send<AppointmentPreviewResponse>('POST', path('appointments', 'preview-warnings'), { envelope: warningsData, body: input });
      return r.warnings;
    },
    async createAppointment(input, options) {
      // 고객은 먼저 등록한다(설계 06 D2) — 이 창구는 고객을 만들지 않는다.
      if (!input.customerId) throw new Error('CUSTOMER_REQUIRED');
      try {
        const created = await http.send<AppointmentSaved>('POST', path('appointments'), {
          envelope: savedData,
          body: {
            customerId: input.customerId,
            staffId: input.staffId,
            menuId: input.menuId ?? null,
            startAt: input.startAt,
            durationMin: input.durationMin,
            cleanupMin: input.cleanupMin,
            memo: input.memo,
            ...(input.sendConfirmation === undefined ? {} : { sendConfirmation: input.sendConfirmation }),
          },
          idempotencyKey: options?.idempotencyKey ?? randomKey(),
        });
        return { ok: true, value: remember(toSaved(created)) };
      } catch (err) {
        return toReject(err);
      }
    },
    async appointment(id) {
      try {
        return remember(toAppointment(await http.get<CalendarReadAppointment>(path('appointments', id), { envelope: appointmentData, query: { includeUnlinked: true } })));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      }
    },
    async revertibleUntil(id) {
      // shortcut: 예약 상세 응답에는 revertibleUntil이 없어(계약) 되돌리기 목록에서 찾는다. 상세 응답에 생기면 그 값을 쓴다.
      const items = await list((cursor) => createHttpRevert(http).listRevertible(cursor));
      return items.find((a) => a.id === id)?.revertibleUntil ?? null;
    },
    async updateAppointment(id, change, options) {
      // 화면 표시용 이름 칸은 보내지 않는다 — 계약에 없는 칸은 서버가 거부한다(UNKNOWN_FIELD).
      const body = Object.fromEntries(Object.entries(change).filter(([k]) => !DISPLAY_ONLY.has(k)));
      try {
        const saved = await http.send<AppointmentSaved>('PATCH', path('appointments', id), { envelope: savedData, body, idempotencyKey: options?.idempotencyKey ?? randomKey() });
        return { ok: true, value: remember(toSaved(saved)) };
      } catch (err) {
        return toReject(err);
      }
    },
    async setStatus(id, to) {
      let version = versions.get(id);
      if (version === undefined) {
        try {
          version = remember(toAppointment(await http.get<CalendarReadAppointment>(path('appointments', id), { envelope: appointmentData }))).version!;
        } catch (err) {
          return toReject(err);
        }
      }
      const request = `${id}|${to}|${version}`;
      const idempotencyKey = statusKeys.get(request) ?? randomKey();
      statusKeys.set(request, idempotencyKey);
      try {
        const saved = await http.send<AppointmentSaved>('PATCH', path('appointments', id), { envelope: savedData, body: { version, status: to }, idempotencyKey });
        statusKeys.delete(request);
        return { ok: true, value: remember(toSaved(saved)) };
      } catch (err) {
        if (!(err instanceof NetworkError)) statusKeys.delete(request);
        return toReject(err);
      }
    },
    async createBlock(input, options) {
      const b = await http.send<ContractBlock>('POST', path('calendar-blocks'), {
        envelope: blockData,
        body: { startAt: input.startAt, endAt: input.endAt, allStaff: input.allStaff, staffIds: input.allStaff ? [] : input.staffIds, memo: input.memo },
        idempotencyKey: options?.idempotencyKey ?? randomKey(),
      });
      return toBlock(b);
    },
    async removeBlock(id, version, options) {
      if (version === undefined) return { ok: false, reason: 'VERSION_CONFLICT' };
      try {
        await http.send<void>('DELETE', path('calendar-blocks', id), { envelope: true, query: { version }, idempotencyKey: options?.idempotencyKey ?? randomKey() });
        return { ok: true, value: null };
      } catch (err) {
        return toReject(err);
      }
    },
    async updateBlock(id, { version, ...fields }, options) {
      if (version === undefined) return { ok: false, reason: 'VERSION_CONFLICT' };
      try {
        const b = await http.send<ContractBlock>('PATCH', path('calendar-blocks', id), {
          envelope: blockData,
          body: { version, ...fields },
          idempotencyKey: options?.idempotencyKey ?? randomKey(),
        });
        return { ok: true, value: toBlock(b) };
      } catch (err) {
        return toReject(err);
      }
    },
  };
}
