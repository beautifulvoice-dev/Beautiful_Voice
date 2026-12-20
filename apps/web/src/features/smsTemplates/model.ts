// 문자 양식(BEA-169, rev.3.1 §7.1). 기본 4종 — 매장을 만들 때 서버가 넣고 지울 수 없다. 본문만 고친다(이름 칸 없음, 설계 D-T9).
// 종류 키는 서버 `crm.shop.sms_templates` 칸의 양식 키와 같다(054).

export type SmsTemplateKey = 'pre_visit' | 'post_session' | 'post_amount' | 'post_general';

export interface SmsTemplate {
  id: string;
  key: SmsTemplateKey;
  body: string;
  version: number;
}

/** 목록·편집기에 보이는 이름과 종류(디자인 04-message-templates). */
export const TEMPLATE_TEXT: Record<SmsTemplateKey, { name: string; kind: string }> = {
  pre_visit: { name: '사전 예약 안내', kind: '사전 예약 안내' },
  post_session: { name: '사후 완료 (횟수권 차감)', kind: '사후 — 횟수권 차감' },
  post_amount: { name: '사후 완료 (금액권 차감)', kind: '사후 — 금액권 차감' },
  post_general: { name: '사후 완료 (일반 방문)', kind: '사후 — 일반 방문' },
};
export const TEMPLATE_ORDER: readonly SmsTemplateKey[] = ['pre_visit', 'post_session', 'post_amount', 'post_general'];

/** 변수 칩 10종(명세 §7.1 이름, 디자인 칩 순서). 어떤 종류에 쓸 수 있는지는 규칙 함수가 정한다(rules.ts). */
export const TEMPLATE_VARIABLES = [
  '고객 이름', '매장 이름', '예약 날짜·시간', '메뉴', '매장 위치·링크',
  '오늘 차감 금액', '지갑 잔액', '오늘 차감 횟수', '남은 횟수', '횟수권 이름', '원장 연락 번호',
] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];
