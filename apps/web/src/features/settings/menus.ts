// 메뉴 화면이 쓰는 문구·값 바꾸기(BEA-167). 메뉴는 이름·기본 관리 시간·기본 준비 시간·기본 가격이 있다(rev.3.1 §4.2).
// 기본 시간은 예약을 넣을 때 미리 채우는 값이다(명세 1 §2.2, 결정 S3).
// 기본 가격은 완료 카드가 선불 잔액에서 뺄 금액이다(rev.3.1 §5) — 0이면 선불 차감을 건너뛴다.
import type { Menu } from '@bv/contracts';
import { MAX_PRICE } from '@bv/scheduling/shop-settings';

/** 시간 고르기(QuantityPicker) 범위. start = "정하기"를 눌렀을 때 처음 값. */
export interface MinutesRange {
  min: number;
  max: number;
  step: number;
  start: number;
}
/** ASSUMPTION: 명세에 없는 화면 값. 관리 5분~8시간, 준비 0~2시간, 5분 간격. 처음 값은 흔한 60분·10분. */
export const DURATION_RANGE: MinutesRange = { min: 5, max: 480, step: 5, start: 60 };
export const PREP_RANGE: MinutesRange = { min: 0, max: 120, step: 5, start: 10 };

/** 목록 한 줄의 시간 설명. 예: "관리 60분 · 준비 10분", "관리 50분", "시간 안 정함". */
export function menuTimeText(m: Pick<Menu, 'defaultDurationMin' | 'defaultPrepMin'>): string {
  const parts: string[] = [];
  if (m.defaultDurationMin !== null) parts.push(`관리 ${m.defaultDurationMin}분`);
  if (m.defaultPrepMin !== null) parts.push(`준비 ${m.defaultPrepMin}분`);
  return parts.length ? parts.join(' · ') : '시간 안 정함';
}

const WON = new Intl.NumberFormat('ko-KR');

/** 원 단위 정수에 천 단위 쉼표를 붙인다. 예: 80000 → "80,000". */
export const formatPrice = (won: number): string => WON.format(won);

/**
 * 기본 가격 칸 글을 원 단위 정수로 바꾼다. 쉼표·공백·끝의 "원"은 무시하고, 비우면 0(계약: 생략 = 0).
 * 음수·소수·글자는 받지 않는다(서버 validateMenu와 같은 기준: 0 이상 정수, MAX_PRICE 이하).
 */
export function parsePriceText(text: string): number | null {
  const digits = text.replace(/[\s,]/gu, '').replace(/원$/u, '');
  if (digits === '') return 0;
  if (!/^\d+$/u.test(digits)) return null;
  const won = Number(digits);
  return won <= MAX_PRICE ? won : null;
}

/** 칸에 처음 채울 글. 0원은 빈칸으로 둔다(안 정한 것과 같게). */
export const priceText = (won: number): string => (won > 0 ? formatPrice(won) : '');

/**
 * 목록 한 줄 설명: 시간 + 가격. 예: "관리 60분 · 준비 10분 · 80,000원".
 * ASSUMPTION: 0원(안 정함)은 목록에 가격을 쓰지 않는다 — 명세에 목록 표시 규칙이 없어 화면을 짧게 둔다.
 */
export function menuSummaryText(m: Pick<Menu, 'defaultDurationMin' | 'defaultPrepMin' | 'defaultPrice'>): string {
  const time = menuTimeText(m);
  return m.defaultPrice > 0 ? `${time} · ${formatPrice(m.defaultPrice)}원` : time;
}
