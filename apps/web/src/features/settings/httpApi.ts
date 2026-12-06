// 설정 창구의 실제 API 구현(#45·#46 서버, 계약 #42). 화면은 SettingsApi만 안다 — 서버 오류 code를 기존 오류 클래스로 옮긴다.
import type { AppointmentRules, BusinessHours, BusinessHoursBody, Closure, Menu, ShopInfo, Staff } from '@bv/contracts';
import type { ResourceErrorCode, ResourceField, SettingsError } from '@bv/scheduling/shop-settings';
import { HttpError, isRecord, resourceOf, sessionPath, shopPath, type Http } from '@/lib/http';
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
const hoursData = (data: unknown) => {
  if (!isRecord(data) || !Object.hasOwn(data, 'businessHours') || (data.businessHours !== null && !isRecord(data.businessHours))) {
    throw new Error('공통 응답 data에 businessHours가 없다');
  }
  return data;
};
const rulesData = (data: unknown) => {
  if (!isRecord(data) || typeof data.requireStaffSelection !== 'boolean') throw new Error('공통 응답 data에 requireStaffSelection이 없다');
  return data;
};
const shopInfoData = resourceOf('shopInfo');
const closureData = resourceOf('closure');
// 옛 JSON({ items })으로 답해도 같은 모양으로 읽게 { items }로 돌려준다(고객 목록과 같은 방식).
const closuresData = (data: unknown) => {
  const items = isRecord(data) ? data.closures : undefined;
  if (!Array.isArray(items) || !items.every(isRecord)) throw new Error('공통 응답 data에 closures 목록이 없다');
  return { items };
};

export function createHttpSettingsApi(http: Http, shopId: string): SettingsApi {
  const path = (...s: string[]) => shopPath(shopId, ...s);
  // 설정 6개·휴무 3개는 세션 주소 + 공통 응답. 메뉴·담당자는 다음 PR에서 옮긴다.
  const settings = (name: string) => sessionPath('settings', name);
  const mapped = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(toSettingsError(e)));
  const key = (o?: { idempotencyKey?: string }) => ({ idempotencyKey: o?.idempotencyKey ?? randomKey() });
  const includeInactive = (o?: { includeInactive?: boolean }) => (o?.includeInactive ? { includeInactive: true } : undefined);

  return {
    async getBusinessHours() {
      return (await mapped(http.get<BusinessHoursBody>(settings('business-hours'), { envelope: hoursData }))).businessHours as BusinessHours | null;
    },
    async putBusinessHours(hours, o) {
      const r = await mapped(http.send<BusinessHoursBody>('PUT', settings('business-hours'), { envelope: hoursData, body: { businessHours: hours }, ...key(o) }));
      return r.businessHours as BusinessHours | null;
    },
    getShopInfo: () => mapped(http.get<ShopInfo>(settings('shop-info'), { envelope: shopInfoData })),
    putShopInfo: (info, o) => mapped(http.send<ShopInfo>('PUT', settings('shop-info'), { envelope: shopInfoData, body: info, ...key(o) })),
    getAppointmentRules: () => mapped(http.get<AppointmentRules>(settings('appointment-rules'), { envelope: rulesData })),
    saveAppointmentRules: (rules, o) =>
      mapped(http.send<AppointmentRules>('PUT', settings('appointment-rules'), { envelope: rulesData, body: { requireStaffSelection: rules.requireStaffSelection }, ...key(o) })),
    async listClosures() {
      return (await mapped(http.get<{ items: Closure[] }>(sessionPath('closures'), { envelope: closuresData }))).items;
    },
    addClosure: (input, o) => mapped(http.send<Closure>('POST', sessionPath('closures'), { envelope: closureData, body: input, ...key(o) })),
    removeClosure: (id, o) => mapped(http.send<void>('DELETE', sessionPath('closures', id), { envelope: true, ...key(o) })),
    async listMenus(o) {
      return (await mapped(http.get<{ items: Menu[] }>(path('menus'), { query: includeInactive(o) }))).items;
    },
    addMenu: (input, o) => mapped(http.send<Menu>('POST', path('menus'), { body: input, ...key(o) })),
    updateMenu: (id, patch, o) => mapped(http.send<Menu>('PATCH', path('menus', id), { body: patch, ...key(o) })),
    async listStaff(o) {
      return (await mapped(http.get<{ items: Staff[] }>(path('staff'), { query: includeInactive(o) }))).items;
    },
    addStaff: (input, o) => mapped(http.send<Staff>('POST', path('staff'), { body: input, ...key(o) })),
    updateStaff: (id, patch, o) => mapped(http.send<Staff>('PATCH', path('staff', id), { body: patch, ...key(o) })),
  };
}
