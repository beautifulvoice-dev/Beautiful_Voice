// 캘린더 조각 모양(화면 설계서 §9.4, 디자인 HTML .ev·.prep·.blk). 색은 tokens.css의 --cal-* 역할만 쓴다(ADR-0008).
// 색만으로 구분하지 않도록 시술은 면, 정리(시술 뒤, rev.3.1)는 보라 빗금, 관리 불가는 회색 빗금 + 글자를 함께 쓴다.
// 정리 칸은 옛 준비 칸의 색 역할(--cal-prep)을 그대로 쓴다 — 토큰 이름 정리는 테마 작업(해나 F1)에서.
import type { AppointmentStatus } from '@/features/calendar/model';

export const KIND_CLASS = {
  care: 'bg-cal-appt text-cal-appt-text',
  cleanup: 'bg-[repeating-linear-gradient(135deg,var(--cal-prep)_0_4px,var(--cal-prep-stripe)_4px_6px)]',
  block: 'bg-[repeating-linear-gradient(135deg,var(--cal-block)_0_6px,var(--cal-block-stripe)_6px_8px)] text-ink-soft',
  closed: 'bg-cal-closed',
} as const;

export function cleanupClass(status: AppointmentStatus): string {
  return status === 'completed'
    ? 'bg-[repeating-linear-gradient(135deg,var(--cal-done)_0_4px,color-mix(in_srgb,var(--cal-done-text)_18%,var(--cal-done))_4px_6px)] text-cal-done-text'
    : KIND_CLASS.cleanup + ' text-cal-appt-text';
}

/** 상태별 예약 칸(설계서 W1·캡처): 완료는 옅게, 노쇼는 빨강. 예정은 기본 관리 색. */
export const STATUS_CLASS: Partial<Record<AppointmentStatus, string>> = {
  completed: 'bg-cal-done text-cal-done-text [&_b]:text-cal-done-text',
  no_show: 'bg-cal-noshow text-cal-noshow-text',
};

/** 겹침 배지와 함께 쓰는 옅은 붉은 바탕 + 또렷한 1px 붉은 테두리(QA-10). 흐린 안쪽 그림자는 어수선해 바꿨다. */
export const OVERLAP_CLASS =
  'bg-[color-mix(in_srgb,var(--cal-overlap)_6%,var(--paper))] shadow-[inset_0_0_0_1px_var(--cal-overlap)]';

/** 상태 배지 톤(설계서 §7·§9.3: positive = 됐다 → 완료, critical = 노쇼). 캡처의 회색과 다르면 설계서를 따른다(11/21 옵마). 칸 바탕의 옅은 완료 색은 캡처대로. */
export const STATUS_TONE: Partial<Record<AppointmentStatus, 'positive' | 'critical'>> = {
  completed: 'positive',
  no_show: 'critical',
};
