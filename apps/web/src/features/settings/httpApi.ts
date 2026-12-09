// 설정 창구의 실제 API 구현(#45·#46 서버, 계약 #42). 화면은 SettingsApi만 안다 — 서버 오류 code를 기존 오류 클래스로 옮긴다.
import type { AppointmentRules, BusinessHours, BusinessHoursBody, Closure, Menu, ShopInfo, Staff } from '@bv/contracts';
import type { ResourceErrorCode, ResourceField, SettingsError } from '@bv/scheduling/shop-settings';
import { HttpError, isRecord, listOf, resourceOf, sessionPath, type Http } from '@/lib/http';
import { randomKey } from './useSaveAction';
import { FieldsInvalidError, SettingsInvalidError, SettingsNotFoundError, VersionConflictError, type SettingsApi } from './api';

/** 서버 거절 → 화면이 아는 오류. 모르는 것은 그대로 던진다(연결 실패 등 → "다시 시도"). */
export function toSettingsError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  const d = err.details;
  switch (err.code) {
    case 'SETTINGS_INVALID':
      return new SettingsInvalidError({ code: d.reason, ...(typeof d.at === 'string' ? { at: d.at } : {}) } as SettingsError);
    case 'VALIDATION_FAILED':
      return new FieldsInvalidError((Array.isArray(d.fields) ? d.fields : []) as { field: ResourceField; code: ResourceErrorCode }[]);
    case 'VERSION_CONFLICT':
      return new VersionConflictError(typeof d.currentVersion === 'number' ? d.currentVersion : 0);
    case 'NOT_FOUND':
      return new SettingsNotFoundError();
    default:
      return err;
  }
}

// 공통 응답 data 확인 — 모양이 다르면 던져서 연결 실패(NetworkError)로 보인다(고객과 같은 방식).
// 영업시간은 두 모양을 다 읽어 화면이 쓰는 요일 키 객체({ businessHours })로 돌려준다(배포 순서와 상관없이 안 깨지게).
// - 지금 서버(2단계): businessHours가 요일 배열 하나.
// - 1단계 서버(#209): businessHours(요일 키 객체) + GET에는 businessHoursByDay(요일 배열). 요일 배열이 있으면 그쪽을 읽는다.
type DayRow = { weekday: number; windows: unknown[] };
const isDayList = (v: unknown): v is DayRow[] =>
  Array.isArray(v) && v.every((d) => isRecord(d) && Number.isInteger(d.weekday) && Array.isArray(d.windows));
const fromDays = (days: DayRow[]) => Object.fromEntries(days.map((d) => [String(d.weekday), d.windows])) as BusinessHours;
/** 화면의 요일 키 객체 → 저장 본문의 요일 배열(월요일부터, 영업하는 요일만). 서버 toDayList와 같은 규칙. */
const toDays = (hours: BusinessHours) =>
  Object.entries(hours).filter(([, windows]) => windows && windows.length > 0)
    .map(([weekday, windows]) => ({ weekday: Number(weekday), windows: windows! }))
    .sort((a, b) => a.weekday - b.weekday);
export const hoursData = (data: unknown): BusinessHoursBody => {
  if (!isRecord(data)) throw new Error('공통 응답 data에 businessHours가 없다');
  const byDay = data.businessHoursByDay;
  if (byDay !== undefined) {
    if (byDay === null) return { businessHours: null };
    if (isDayList(byDay)) return { businessHours: fromDays(byDay) };
  }
  const hours = data.businessHours;
  if (hours === null) return { businessHours: null };
  if (isDayList(hours)) return { businessHours: fromDays(hours) };
  if (isRecord(hours)) return { businessHours: hours as BusinessHours };
  throw new Error('공통 응답 data에 businessHours가 없다');
};
export const rulesData = (data: unknown) => {
  if (!isRecord(data) || typeof data.requireStaffSelection !== 'boolean') throw new Error('공통 응답 data에 requireStaffSelection이 없다');
  return data;
};
const shopInfoData = resourceOf('shopInfo');
const closureData = resourceOf('closure');
const menuData = resourceOf('menu');
// 1단계 호환: 옛 서버는 담당자 하나를 staffMember로 준다. 서버 2단계(staff만) 전에 웹이 먼저 나가도 읽는다.
const staffMemberData = (data: unknown) => resourceOf(isRecord(data) && isRecord(data.staff) ? 'staff' : 'staffMember')(data);

export function createHttpSettingsApi(http: Http): SettingsApi {
  // 설정 6개·휴무 3개·메뉴·담당자 6개는 세션 주소 + 공통 응답. 캘린더(calendar/httpApi)도 같은 도우미로 공통 응답을 읽는다.
  const settings = (name: string) => sessionPath('settings', name);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toSettingsError(e)));
  const key = (o?: { idempotencyKey?: string }) => ({ idempotencyKey: o?.idempotencyKey ?? randomKey() });
  const includeInactive = (o?: { includeInactive?: boolean }) => (o?.includeInactive ? { includeInactive: true } : undefined);

  return {
    async getBusinessHours() {
      return (await mapped(http.get<BusinessHoursBody>(settings('business-hours'), { envelope: hoursData }))).businessHours as BusinessHours | null;
    },
    async putBusinessHours(hours, o) {
      // 2단계: 저장 본문도 요일 배열로 보낸다(#209부터 서버가 받는다). null은 미설정, 빈 배열은 모든 요일 휴무.
      const body = { businessHours: hours === null ? null : toDays(hours) };
      const r = await mapped(http.send<BusinessHoursBody>('PUT', settings('business-hours'), { envelope: hoursData, body, ...key(o) }));
      return r.businessHours as BusinessHours | null;
    },
    getShopInfo: () => mapped(http.get<ShopInfo>(settings('shop-info'), { envelope: shopInfoData })),
    putShopInfo: (info, o) => mapped(http.send<ShopInfo>('PUT', settings('shop-info'), { envelope: shopInfoData, body: info, ...key(o) })),
    getAppointmentRules: () => mapped(http.get<AppointmentRules>(settings('appointment-rules'), { envelope: rulesData })),
    saveAppointmentRules: (rules, o) =>
      mapped(http.send<AppointmentRules>('PUT', settings('appointment-rules'), { envelope: rulesData, body: { requireStaffSelection: rules.requireStaffSelection }, ...key(o) })),
    async listClosures() {
      return (await mapped(http.get<{ items: Closure[] }>(sessionPath('closures'), { envelope: listOf('closures') }))).items;
    },
    addClosure: (input, o) => mapped(http.send<Closure>('POST', sessionPath('closures'), { envelope: closureData, body: input, ...key(o) })),
    removeClosure: (id, o) => mapped(http.send<void>('DELETE', sessionPath('closures', id), { envelope: true, ...key(o) })),
    async listMenus(o) {
      return (await mapped(http.get<{ items: Menu[] }>(sessionPath('menus'), { envelope: listOf('menus'), query: includeInactive(o) }))).items;
    },
    addMenu: (input, o) => mapped(http.send<Menu>('POST', sessionPath('menus'), { envelope: menuData, body: input, ...key(o) })),
    updateMenu: (id, patch, o) => mapped(http.send<Menu>('PATCH', sessionPath('menus', id), { envelope: menuData, body: patch, ...key(o) })),
    async listStaff(o) {
      return (await mapped(http.get<{ items: Staff[] }>(sessionPath('staff'), { envelope: listOf('staff'), query: includeInactive(o) }))).items;
    },
    addStaff: (input, o) => mapped(http.send<Staff>('POST', sessionPath('staff'), { envelope: staffMemberData, body: input, ...key(o) })),
    updateStaff: (id, patch, o) => mapped(http.send<Staff>('PATCH', sessionPath('staff', id), { envelope: staffMemberData, body: patch, ...key(o) })),
  };
}
