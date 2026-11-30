// 문자 양식 창구(BEA-169). 화면은 이 인터페이스만 안다.
// 실제 API는 `GET /api/sms-templates`, `PATCH /api/sms-templates/{id}`(계약 #116, 서버 #118) — httpApi.ts.
import type { SmsTemplateInvalidReason } from '@bv/contracts';
import { validateSmsTemplate } from '@bv/sms';
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import { createHttpSmsTemplateApi } from './httpApi';
import type { SmsTemplate } from './model';

/** 409 VERSION_CONFLICT — 다른 곳에서 먼저 고쳤다. 서버가 최신 양식을 같이 준다(계약 details.current). 입력은 두고 보여 준다. */
export class SmsTemplateConflictError extends Error {
  constructor(readonly current: SmsTemplate | null = null) {
    super('VERSION_CONFLICT');
  }
}

/** 422 TEMPLATE_INVALID — 서버가 본문을 거부했다(@bv/sms와 같은 이유·위치). 화면 검사를 지나쳐 온 경우의 마지막 방어. */
export class SmsTemplateInvalidError extends Error {
  constructor(readonly reason: SmsTemplateInvalidReason, readonly detail: { index?: number; variable?: string; byteLength?: number } = {}) {
    super('TEMPLATE_INVALID');
  }
}

export interface SmsTemplateApi {
  list(): Promise<SmsTemplate[]>;
  /** 본문만 고친다. 읽은 version을 보내고, 같은 내용 재시도는 같은 Idempotency-Key. */
  update(id: string, body: string, options?: { version?: number; idempotencyKey?: string }): Promise<SmsTemplate>;
}

/** 합성 기본 문구(디자인 시안 예시). 실제 기본 문구는 매장을 만들 때 서버가 넣는다(T5). */
const DEFAULTS: SmsTemplate[] = [
  { id: 't-pre', key: 'pre_visit', version: 1, body: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} {메뉴} 예약 안내드립니다.' },
  {
    id: 't-session', key: 'post_session', version: 1,
    body: '[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 관리 받으시느라 고생 많으셨습니다.\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.',
  },
  { id: 't-amount', key: 'post_amount', version: 1, body: '[{매장 이름}] {고객 이름}님, 오늘 {오늘 차감 금액} 차감 후 잔액 {지갑 잔액}입니다.' },
  { id: 't-general', key: 'post_general', version: 1, body: '[{매장 이름}] {고객 이름}님, 오늘 방문해 주셔서 감사합니다.' },
];

/** 서버 전 임시 저장소(브라우저 메모리). 한 매장 기준. */
export function createMemorySmsTemplateApi(seed: SmsTemplate[] = DEFAULTS): SmsTemplateApi {
  const rows = seed.map((t) => ({ ...t }));
  return {
    async list() {
      return rows.map((t) => ({ ...t }));
    },
    async update(id, body, options) {
      const t = rows.find((r) => r.id === id);
      if (!t) throw new Error('TEMPLATE_NOT_FOUND');
      if (options?.version !== undefined && options.version !== t.version) throw new SmsTemplateConflictError({ ...t });
      // 서버(#118)와 같은 검사 — 가짜 모드에서도 저장 거부가 똑같이 보이게.
      const checked = validateSmsTemplate(t.key, body);
      if (!checked.ok) {
        const { code, ...detail } = checked.error;
        throw new SmsTemplateInvalidError(code as SmsTemplateInvalidReason, detail as { index?: number; variable?: string; byteLength?: number });
      }
      t.body = body;
      t.version += 1;
      return { ...t };
    },
  };
}

/** undefined = 주입 안 함, null = "실제 API 없음"을 주입(테스트 — 준비 중 화면). */
const SmsTemplateApiContext = createContext<SmsTemplateApi | null | undefined>(undefined);
export const SmsTemplateApiProvider = SmsTemplateApiContext.Provider;

let fakeApi: SmsTemplateApi | null = null;
/**
 * 주입한 것(테스트) → 가짜 모드면 메모리 → 아니면 실제 API. 매장은 로그인 세션이 정해서 shopId가 필요 없다(ADR-0009).
 * 배포 빌드에서 가짜 성공을 보이지 않게 실제 모드에서는 메모리를 쓰지 않는다(apiMode 규칙).
 */
export function useSmsTemplateApi(): SmsTemplateApi | null {
  const injected = useContext(SmsTemplateApiContext);
  return useMemo(() => {
    if (injected !== undefined) return injected;
    if (FAKE_API) return (fakeApi ??= createMemorySmsTemplateApi());
    return createHttpSmsTemplateApi(http);
  }, [injected]);
}
