// M1 CRM 계약 타입 — crm.openapi.yaml과 같은 모양. 웹(apps/web)과 서버(apps/server)가 같이 쓴다.
import type { ConfirmationSmsPlan } from './actions';

// yaml을 바꾸면 여기도 같이 바꾼다. 응답 타입은 모든 칸이 온다(값이 없으면 null) — yaml 응답 스키마의 required와 같다.

/** 고칠 수 있는 행의 공통 칸. version은 동시 수정 거부(409 VERSION_CONFLICT)에 쓴다. 올리는 건 DB 트리거(#43). */
export interface RowMeta {
  id: string;
  version: number;
  /** ISO-8601 */
  createdAt: string;
  updatedAt: string;
}

/** 수정 요청: 보낸 필드만 바뀐다(null은 비우기). version만 필수. */
export type PatchOf<T> = Partial<T> & { version: number };

// ── 설정 ──
export interface OpenWindow {
  /** 서울 시각 "HH:MM" */
  open: string;
  /** "HH:MM" 또는 "24:00" */
  close: string;
}
/** 요일 '1'(월)~'7'(일). 키가 없는 요일은 영업하지 않음. */
export type BusinessHours = Partial<Record<'1' | '2' | '3' | '4' | '5' | '6' | '7', OpenWindow[]>>;
export interface BusinessHoursBody {
  /** null = 아직 넣지 않음 → 예약 저장 때 영업시간 검사 안 함 */
  businessHours: BusinessHours | null;
}
export interface BusinessHoursDay {
  weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  windows: OpenWindow[];
}
/** 저장 본문의 영업시간: 요일 배열. 빈 배열은 모두 휴무, null은 미설정. 2단계에서 공통 응답도 이 모양 하나가 된다. */
export interface BusinessHoursData {
  businessHours: BusinessHoursDay[] | null;
}
/** 영업시간 응답(옛 JSON·공통 응답 같은 모양). 요일 키 객체는 2단계에서 공통 응답에서 뺀다. */
export interface BusinessHoursResponse extends BusinessHoursBody {
  businessHoursByDay: BusinessHoursDay[] | null;
}

/**
 * 매장 안내 정보(crm.shop 칸, BEA-166). GET 응답·PUT 본문이 같은 모양이고 모든 칸이 온다(없으면 null).
 * 매장당 한 행이라 version 없이 통째로 바꾼다. 링크는 http·https만(ASSUMPTION).
 */
export interface ShopInfo {
  refundPolicy: string | null;
  naverPlaceUrl: string | null;
  instagramUrl: string | null;
  landingUrl: string | null;
  locationText: string | null;
  /** 원장 연락 번호(숫자만, 정본 M6-R22). 모든 문자 꼬리말("문의 …")에 쓰고, null이면 문자를 보내지 않는다(D-38·D-73). */
  ownerContactPhone: string | null;
}

/** PUT 본문. ownerContactPhone을 빼면 지금 값을 그대로 둔다(칸이 없던 옛 웹 호환), null·빈 글이면 비운다. */
export type ShopInfoInput = Omit<ShopInfo, 'ownerContactPhone'> & { ownerContactPhone?: string | null };

/**
 * 예약 규칙(GET/PUT settings/appointment-rules, S3 rev.3.1 §3.2). 매장당 한 행.
 * ASSUMPTION: shop-info처럼 version 없이 바꾼다 — 설정 버전 저장 방식은 리더 확인 뒤 더한다.
 */
export interface AppointmentRules {
  /** 켜면 새 예약·시간·담당자 변경에서 담당자 필수. 기존 미지정 예약의 메모 수정은 허용. */
  requireStaffSelection: boolean;
  /** "예약장 옮기는 중"(D-173)이 꺼지는 시각(켠 시각 + 7일). 꺼져 있으면 null. 켜진 동안 손 입력 "예약 추가"의 확정 문자 스위치는 꺼진 채 열린다. */
  ledgerMoveUntil: string | null;
}

/** PUT settings/appointment-rules 본문. 빠진 칸은 지금 값 유지. */
export interface AppointmentRulesInput {
  requireStaffSelection?: boolean;
  /** 켜기·끄기(D-173). 이미 켜져 있을 때 다시 켜도 꺼지는 시각은 그대로다. */
  ledgerMove?: boolean;
}

export type ClosureInput =
  | { kind: 'weekly'; weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7; note?: string | null }
  | { kind: 'holiday' | 'vacation'; startDate: string; endDate: string; note?: string | null };
export type Closure = ClosureInput & { id: string };

export interface MenuFields {
  name: string;
  /** 시술 5~600분. 밖이면 422 VALIDATION_FAILED */
  defaultDurationMin: number | null;
  /** 시술 뒤 정리 0~180분(rev.3.1) */
  defaultCleanupMin: number | null;
  /** 원 단위 정수, 0 이상. 등록에서 생략하면 0 */
  defaultPrice: number;
}
/** S3 전환 기간에만 쓰는 옛 이름 — defaultCleanupMin과 같은 값. 웹 전환(S3 ③) 뒤 지운다. */
interface LegacyMenuFields {
  /** @deprecated defaultCleanupMin을 쓴다 */
  defaultPrepMin: number | null;
}
export type MenuInput = Pick<MenuFields, 'name'> & Partial<Omit<MenuFields, 'name'> & LegacyMenuFields>;
export type MenuPatch = PatchOf<MenuFields & LegacyMenuFields & { active: boolean }>;
export interface Menu extends MenuFields, LegacyMenuFields, RowMeta {
  active: boolean;
}

export interface Staff extends RowMeta {
  name: string;
  active: boolean;
}
export type StaffPatch = PatchOf<{ name: string; active: boolean }>;

// ── 고객 ──
export interface CustomerFields {
  name: string;
  /** 숫자만(예 01000000001). 표시 하이픈은 화면이 붙인다. */
  phone: string | null;
  /** 특이사항(customer.notes). @deprecated rev.3.1은 누적 기록(customer_notes)으로 — 화면 전환 뒤 Sprint 2에 지움(설계 D10). */
  memo: string | null;
  /** YYYY-MM-DD */
  birthdate: string | null;
  /** @deprecated neighborhood로 — 화면 전환 뒤 Sprint 2에 지움(설계 D10). */
  address: string | null;
  /** 동네(rev.3.1 §4.1, 화면 이름 "거주지"). */
  neighborhood: string | null;
}
export type CustomerInput = Pick<CustomerFields, 'name'> & Partial<Omit<CustomerFields, 'name'>> & {
  /** 등록 화면 "특이사항" → 같은 저장에서 첫 기록 1건(설계 D8). 비었으면 기록 없음. */
  firstNote?: string | null;
};
/** active(숨김·되살리기)·smsOptOut(수신 거부)도 PATCH로 바꾼다. 옛 PUT …/active·…/sms-opt-out은 deprecated. */
export type CustomerPatch = PatchOf<CustomerFields> & { active?: boolean; smsOptOut?: boolean };
/** 출처(created_source)는 서버가 정하고 응답에 넣지 않는다(M12-R8). */
export interface Customer extends CustomerFields, RowMeta {
  active: boolean;
  deactivatedAt: string | null;
  /** 문자 수신 거부. 바꾸기는 PUT …/customers/{id}/sms-opt-out(CustomerSmsOptOutBody). */
  smsOptOut: boolean;
  /** 서버가 번호로 계산(저장 안 함). landline이면 화면이 "문자 수신 불가 번호" 표시. 번호 없거나 알 수 없으면 null. */
  phoneKind: 'mobile' | 'landline' | null;
}
/** 고객 목록 한 줄 = 고객 + 지갑 요약(디자인 목록 줄). 목록 쿼리가 함께 읽는다(줄마다 지갑 요청 없음). */
export interface CustomerListItem extends Customer {
  /** 선불 잔액(원). 지움 표시 거래를 뺀 합, 음수 그대로(M6-R14). */
  prepaidBalance: number;
  /** 보이는 대표 횟수권(is_primary)과 남은 횟수. 없으면 null. */
  primaryPass: { name: string; remainingSessions: number } | null;
}
/** 고객 누적 기록(customer_notes). 쓰기만 — 고치기·지우기 없음. 출처는 응답에 없다(M12-R8). */
export interface CustomerNote {
  id: string;
  content: string;
  createdAt: string;
}
export interface CustomerNoteInput {
  content: string;
}
/** 수신 거부 켜기·끄기. 켜면 대기 문자 취소·문자 카드 무효, 끄면 사전 안내 다시 만들기(같은 저장, 설계 D5). */
export interface CustomerSmsOptOutBody {
  version: number;
  smsOptOut: boolean;
}
export interface CustomerActiveBody {
  version: number;
  active: boolean;
}
export interface SameNameCheckRequest {
  name: string;
  phone?: string | null;
  /** 수정 중인 고객 자신은 후보에서 뺀다. */
  excludeId?: string;
}
export interface SameNameCheckResponse {
  needsReview: boolean;
  /** 비활성 고객도 후보에 넣고 active=false로 알린다 — 새로 등록하기 전에 되살리기를 권할 수 있게(S4). */
  candidates: { customerId: string; name: string; phone: string | null; hint: 'same_phone' | 'phone_missing' | 'different_phone'; active: boolean }[];
}

// ── 캘린더·예약 ──
export type AppointmentStatus = 'scheduled' | 'completed' | 'cancelled' | 'no_show' | 'voided';

export interface AppointmentFields {
  customerId: string;
  menuId: string | null;
  /** null = 담당자 미지정(등록에서 생략도 같음). 수정에서 생략은 그대로, null은 해제. */
  staffId: string | null;
  /** 시술 시작(ISO-8601+offset) */
  startAt: string;
  /** 시술 5~600분 */
  durationMin: number;
  /** 시술 뒤 정리 0~180분. 점유 = [startAt, startAt + durationMin + cleanupMin) */
  cleanupMin: number;
  memo: string | null;
}
/** S3 전환 기간에만 쓰는 옛 이름 — cleanupMin과 같은 값(요청에는 둘 중 하나만). 웹 전환(S3 ③) 뒤 지운다. */
interface LegacyAppointmentFields {
  /** @deprecated cleanupMin을 쓴다(뜻도 015부터 시술 뒤 정리 시간) */
  prepMin: number;
}
/**
 * 손 입력 확정 문자 스위치(M7-F2). 등록: 등록 확정 문자(D-34, 화면 기본 켬). 수정: 시작 시각이 바뀔 때 변경 확정 문자(D-79).
 * 생략하면 문자를 만들지 않고 응답에 confirmationSms도 없다(스위치를 모르는 호출).
 */
export interface ConfirmationSwitch {
  sendConfirmation?: boolean;
}
export type AppointmentInput = Pick<AppointmentFields, 'customerId' | 'startAt' | 'durationMin'> &
  Partial<Omit<AppointmentFields, 'customerId' | 'startAt' | 'durationMin'> & LegacyAppointmentFields> & ConfirmationSwitch;
export type AppointmentPatch = PatchOf<AppointmentFields & LegacyAppointmentFields> & ConfirmationSwitch & { status?: never };
/** PATCH appointments/{id} 상태 변경. voided = 24시간 되돌리기(되돌리기 대상 예약만, 이 PATCH에서만). */
export interface AppointmentStatusPatch {
  version: number;
  status: AppointmentStatus;
}
export interface Appointment extends AppointmentFields, LegacyAppointmentFields, RowMeta {
  status: AppointmentStatus;
  customerName: string;
  /** 예약에 저장한 메뉴 이름(등록·메뉴 변경 때의 이름). 메뉴가 없으면 null */
  menuName: string | null;
  /** 이 예약과 겹치는 활성 차단 id(충돌 표시, AC-CRM-3). 미지정 예약은 모든 차단이 대상 */
  blockedBy: string[];
  /** 조회 시점에 점유가 겹치는 다른 점유 예약 id(같은 담당자이거나 한쪽이 미지정) */
  overlappingAppointmentIds: string[];
}

/** GET 예약 목록·상세에서 includeUnlinked=true일 때의 읽기 응답. */
export type CalendarReadAppointment = Omit<Appointment, 'customerId'> & { customerId: string | null };

export type CalendarReadAppointmentListResponse = Omit<AppointmentListResponse, 'data'> & {
  data: { appointments: CalendarReadAppointment[]; nextCursor: string | null };
};

/** 되돌리기 목록(GET appointments?revertible=true) 항목. 다른 응답의 Appointment에는 없다. */
export interface RevertibleAppointment extends Appointment {
  /** 이 시각 전까지 되돌릴 수 있다(등록 때 DB 시각 + 24시간, 정각은 안 됨). */
  revertibleUntil: string;
}
export interface RevertibleAppointmentListResponse {
  success: true;
  data: { appointments: RevertibleAppointment[]; nextCursor: string | null };
  error: null;
}
/** 409 UNDO_BLOCKED의 details. */
export interface UndoBlockedDetails {
  /** NOT_REVERTIBLE 대상 아님(손 입력 등) · TARGET_CHANGED 등록 뒤 상태나 다섯 칸이 바뀜 · EXPIRED 기한 지남 */
  reason: 'NOT_REVERTIBLE' | 'TARGET_CHANGED' | 'EXPIRED';
}

/** 저장 판정 경고(rev.3.1 §4.2). 순서: 예약 겹침 → 차단 겹침 → 영업시간 밖/휴무. */
export interface BookingWarning {
  code: 'OVERLAP_APPOINTMENT' | 'OVERLAP_BLOCK' | 'OUTSIDE_BUSINESS_HOURS' | 'CLOSED_DAY' | 'PRE_VISIT_ALREADY_SENT'
    /** 관리 완료 되돌리기(상태 API)만: 남은 차감 거래 id / 이미 나간 사후 문자 id (rev.3.1 §5.3). */
    | 'LINKED_DEDUCTION_REMAINS' | 'POST_VISIT_ALREADY_SENT'
    /**
     * 24시간 되돌리기(status voided)만: 취소한 안 나간 확정·사전 안내 문자 id / 나갔거나 나가는 중이라 그대로 둔 문자 id(취소 문자 카드 전까지)
     * / 한 통이라도 나갔을 때 만든 취소 문자 카드 id(D-143, 원래 예약 시각에 만료 D-144)
     */
    | 'BOOKING_SMS_CANCELLED' | 'BOOKING_SMS_ALREADY_SENT' | 'CANCEL_SMS_CARD_CREATED';
  /** 겹치는 예약·차단 id(같은 매장). 영업시간·휴무는 빈 배열 */
  relatedIds: string[];
}
/** 예약 쓰기(등록·수정·상태) 응답 = 예약 + 그 저장 시점의 경고(없으면 []). */
export interface AppointmentSaved extends Appointment {
  warnings: BookingWarning[];
  /**
   * 본문에 sendConfirmation을 보낸 저장에만: 등록·변경 확정 문자를 잡았는지와 안 보내는 이유. 수정은 예정 예약의 시작 시각이
   * 바뀐 때만 온다. 공통 응답에서는 data.appointment 옆(data.confirmationSms)에 온다.
   */
  confirmationSms?: ConfirmationSmsPlan;
}
/**
 * POST appointments/preview-warnings — 새 예약(appointmentId 없음) 또는 기존 예약 수정(appointmentId·version + 바꿀 필드).
 * 새 예약 미리 보기는 customerId가 선택이다(고객을 고르기 전에도 부른다 — 판정에 고객은 쓰지 않음).
 */
export type AppointmentPreviewRequest =
  | (Omit<AppointmentInput, 'customerId'> & { customerId?: string; appointmentId?: undefined })
  | (Partial<AppointmentFields & LegacyAppointmentFields> & { appointmentId: string; version: number });
export interface AppointmentPreviewResponse {
  warnings: BookingWarning[];
}
export interface AppointmentStatusBody {
  version: number;
  /** voided는 되돌리기 전용이라 고를 수 없다. */
  status: Exclude<AppointmentStatus, 'voided'>;
}

export interface CalendarBlockFields {
  startAt: string;
  endAt: string;
  /** true면 매장 전체(이후 추가되는 담당자 포함) */
  allStaff: boolean;
  /** allStaff=false일 때 1명 이상 */
  staffIds: string[];
  memo: string | null;
}
export type CalendarBlockInput = Omit<CalendarBlockFields, 'memo'> & { memo?: string | null };
export type CalendarBlockPatch = PatchOf<CalendarBlockFields>;
export interface CalendarBlock extends CalendarBlockFields, RowMeta {}

/** GET /calendar?from&to — from~to는 매장 날짜, 마지막 날 포함, 최대 42일 */
export interface AppointmentListResponse {
  success: true;
  data: { appointments: Appointment[]; nextCursor: string | null };
  error: null;
}

/** 방문 기록의 차감(정본 M6-R13·M8-R7). amount는 양수(원 또는 회). cancelled = 24시간 되돌리기로 차감취소됨. */
export interface VisitDeduction {
  entryId: string;
  unitType: 'amount' | 'sessions';
  passName: string | null;
  amount: number;
  cancelled: boolean;
}

/** GET /api/customers/{customerId}/appointments 항목 — when=past면 deductions가 붙는다. */
export interface CustomerAppointment extends Appointment {
  deductions?: VisitDeduction[];
}

/** GET /api/customers/{customerId}/appointments?when=upcoming|past */
export interface CustomerAppointmentListResponse {
  success: true;
  data: { appointments: CustomerAppointment[]; nextCursor: string | null };
  error: null;
}

/** POST /api/customers/{customerId}/merges — 번호 합치기(정본 M6-R10). */
export interface CustomerMergeRequest {
  fromCustomerId: string;
  fromCustomerVersion: number;
  customerVersion: number;
  actionCardId?: string;
}
export interface CustomerMergeMoved {
  appointments: number; notes: number; walletEntries: number; passes: number; smsMessages: number; cards: number;
}
export interface CustomerMergeResponse {
  success: true;
  data: { customer: Customer; moved: CustomerMergeMoved };
  error: null;
}

/** CRM 쓰기 오류 코드(공통 코드에 더해). details에 개인정보를 넣지 않는다. */
export type CrmErrorCode =
  | 'VALIDATION_FAILED' // 422, details.fields: [{field, code}]
  | 'SETTINGS_INVALID' // 422, details: {reason, at}
  | 'VERSION_CONFLICT' // 409, details: {currentVersion}
  | 'NO_CHANGE' // 409
  | 'PHONE_IN_USE' // 409, 같은 매장에 같은 번호 고객(숨김 포함). details: {customerId, active} — 이름·번호는 넣지 않음
  | 'INVALID_TRANSITION' // 409
  | 'TARGET_CHANGED' // 409, 고르기 카드가 생긴 뒤 합칠 고객이 바뀜(카드는 failed)
  | 'UNDO_BLOCKED' // 409, details: UndoBlockedDetails
  // S3 rev.3.1부터 예약 쓰기는 아래 네 코드로 거부하지 않는다(warnings로 알림). 웹 전환(S3 ③) 뒤 지운다.
  | 'STAFF_OVERLAP'
  | 'BLOCKED'
  | 'OUTSIDE_BUSINESS_HOURS'
  | 'CLOSED_DAY'
  | 'INVALID_RANGE'; // 400
