// 문자 양식 창구(BEA-169). 화면은 이 인터페이스만 안다.
// 실제 API(`GET /api/sms-templates`, `PATCH /api/sms-templates/:id`, 서버 설계 T1)는 템플릿 표(주드 018, #98)가 들어온 뒤 붙인다.
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import type { SmsTemplate } from './model';

/** 409 VERSION_CONFLICT — 다른 곳에서 먼저 고쳤다. 입력은 두고 다시 불러온다(설계 05 D4와 같은 틀). */
export class SmsTemplateConflictError extends Error {
  constructor() {
    super('VERSION_CONFLICT');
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
      if (options?.version !== undefined && options.version !== t.version) throw new SmsTemplateConflictError();
      t.body = body;
      t.version += 1;
      return { ...t };
    },
  };
}

/** undefined = 주입 안 함, null = "실제 API 없음"을 주입(테스트). */
const SmsTemplateApiContext = createContext<SmsTemplateApi | null | undefined>(undefined);
export const SmsTemplateApiProvider = SmsTemplateApiContext.Provider;

let fakeApi: SmsTemplateApi | null = null;
/**
 * 주입한 것(테스트) → 가짜 모드면 메모리 → 아니면 null(실제 API가 아직 없어 화면이 "준비 중").
 * 배포 빌드에서 가짜 성공을 보이지 않게 실제 모드에서는 메모리를 쓰지 않는다(apiMode 규칙).
 */
export function useSmsTemplateApi(): SmsTemplateApi | null {
  const injected = useContext(SmsTemplateApiContext);
  return useMemo(() => {
    if (injected !== undefined) return injected;
    if (FAKE_API) return (fakeApi ??= createMemorySmsTemplateApi());
    return null;
  }, [injected]);
}
