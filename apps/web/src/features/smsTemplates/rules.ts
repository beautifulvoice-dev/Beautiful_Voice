// 문자 양식 규칙의 연결 지점(설계 D-T8, 서버 설계 T2·T3). 화면은 이 모양만 안다.
// 진짜 규칙(10종 변수 허용표 · EUC-KR · 90B SMS/2,000B LMS · 저장 거부 위치)은 주드 문자 엔진의 검사 함수가
// 공유 패키지(packages/*)로 오면 그것으로 바꾼다 — 서버 저장 검사와 같은 함수를 쓰려고 화면에 규칙을 따로 만들지 않는다.
import { TEMPLATE_VARIABLES, type SmsTemplateKey, type TemplateVariable } from './model';

export interface TemplatePreview {
  /** 샘플 값으로 채운 문자. */
  text: string;
  /** 연결 전에는 undefined — 화면은 "바이트 계산 준비 중". */
  byteLength?: number;
  messageType?: 'SMS' | 'LMS';
  /** 저장할 수 없는 이유와 위치(글자 index). 연결 전에는 없음. */
  error?: { message: string; index?: number };
}

export interface TemplateRules {
  /** 그 종류에 쓸 수 있는 변수. null = 아직 모름(칩을 모두 켜 둔다). */
  allowed(key: SmsTemplateKey): readonly TemplateVariable[] | null;
  preview(key: SmsTemplateKey, body: string): TemplatePreview;
}

/** 미리보기 샘플 값(합성 — 실제 고객 아님, 디자인 시안 예시). */
const SAMPLE: Record<TemplateVariable, string> = {
  '고객 이름': '이서연',
  '매장 이름': '뷰티풀 에스테틱',
  '예약 날짜·시간': '12월 2일(수) 오후 3:00',
  '메뉴': '윤곽관리',
  '매장 위치·링크': '합성시 가상구 1층',
  '오늘 차감 금액': '50,000원',
  '지갑 잔액': '320,000원',
  '오늘 차감 횟수': '1회',
  '남은 횟수': '5회',
  '횟수권 이름': '윤곽관리 10회권',
};

/**
 * 연결 전 임시 규칙: 샘플 값 치환만 한다(`{{`·`}}`는 글자 `{`·`}`, 모르는 변수는 그대로 둔다).
 * ASSUMPTION(D-T8): 허용표·바이트·저장 거부는 검사 함수가 연결될 때 보인다. 서버가 저장 때 최종 검사한다.
 */
export const sampleRules: TemplateRules = {
  allowed: () => null,
  preview: (_key, body) => ({
    text: body.replace(/\{\{|\}\}|\{([^{}]+)\}/g, (m, name: string | undefined) => {
      if (m === '{{') return '{';
      if (m === '}}') return '}';
      return (TEMPLATE_VARIABLES as readonly string[]).includes(name!) ? SAMPLE[name as TemplateVariable] : m;
    }),
  }),
};
