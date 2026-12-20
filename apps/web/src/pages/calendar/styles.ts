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

export function cleanupClass(status: AppointmentStatus, overlap = false): string {
  if (overlap || status === 'no_show') {
    return 'bg-[repeating-linear-gradient(135deg,var(--cal-noshow)_0_4px,color-mix(in_srgb,var(--cal-overlap)_19%,var(--cal-noshow))_4px_6px)] text-cal-noshow-text';
  }
  return status === 'completed'
    ? 'bg-[repeating-linear-gradient(135deg,var(--cal-done)_0_4px,color-mix(in_srgb,var(--cal-done-text)_18%,var(--cal-done))_4px_6px)] text-cal-done-text'
    : KIND_CLASS.cleanup + ' text-cal-appt-text';
}

/** 상태별 예약 칸(설계서 W1·캡처): 완료는 옅게, 노쇼는 빨강. 예정은 기본 관리 색. */
export const STATUS_CLASS: Partial<Record<AppointmentStatus, string>> = {
  completed: 'bg-cal-done text-cal-done-text [&_b]:text-cal-done-text',
  no_show: 'bg-cal-noshow text-cal-noshow-text',
};

/** 한 테두리를 본문과 정리 띠 위에 그려 모서리와 호버 색이 한 번에 바뀌게 한다. */
export const CARD_FRAME = 'overflow-hidden rounded-lg after:pointer-events-none after:absolute after:inset-0 after:z-[3] after:rounded-[inherit] after:shadow-[inset_0_0_0_var(--calendar-card-line-width,1px)_var(--calendar-card-line),inset_0_0_12px_var(--calendar-card-glow,transparent)] motion-safe:after:transition-shadow focus-visible:[--calendar-card-line-width:2px] has-[:focus-visible]:[--calendar-card-line-width:2px]';

// 예약 카드는 평소 테두리 없이 바탕색만 — 호버 때 테두리와 안쪽 음영이 함께 생긴다(겹침 카드의 호버 음영과 같은 방식).
export const CARD_FRAME_BRAND = '[--calendar-card-line:transparent] hover:[--calendar-card-line:color-mix(in_srgb,var(--brand)_68%,transparent)] hover:[--calendar-card-glow:color-mix(in_srgb,var(--brand)_22%,transparent)] focus-within:[--calendar-card-line:var(--brand)] data-[active=true]:[--calendar-card-line:var(--brand)]';

export const CARD_FRAME_NEUTRAL = '[--calendar-card-line:color-mix(in_srgb,var(--cal-done-text)_32%,transparent)] hover:[--calendar-card-line:color-mix(in_srgb,var(--cal-done-text)_70%,transparent)] focus-within:[--calendar-card-line:var(--cal-done-text)] data-[active=true]:[--calendar-card-line:var(--cal-done-text)]';

/** 완료한 예약 — 평소 테두리 없음, 호버 때 테두리 + 음영. 관리 불가 시간(차단)은 위 NEUTRAL 그대로 테두리를 둔다. */
export const CARD_FRAME_DONE = '[--calendar-card-line:transparent] hover:[--calendar-card-line:color-mix(in_srgb,var(--cal-done-text)_70%,transparent)] hover:[--calendar-card-glow:color-mix(in_srgb,var(--cal-done-text)_20%,transparent)] focus-within:[--calendar-card-line:var(--cal-done-text)] data-[active=true]:[--calendar-card-line:var(--cal-done-text)]';

export const CARD_FRAME_CRITICAL = '[--calendar-card-line:color-mix(in_srgb,var(--cal-overlap)_28%,transparent)] [--calendar-card-glow:color-mix(in_srgb,var(--cal-overlap)_13%,transparent)] hover:[--calendar-card-glow:color-mix(in_srgb,var(--cal-overlap)_28%,transparent)] focus-within:[--calendar-card-line:var(--cal-overlap)] data-[active=true]:[--calendar-card-line:var(--cal-overlap)]';

export const OVERLAP_CLASS = 'bg-[color-mix(in_srgb,var(--cal-overlap)_6%,var(--paper))]';

/** 상태 배지 톤(설계서 §7·§9.3: positive = 됐다 → 완료, critical = 노쇼). 캡처의 회색과 다르면 설계서를 따른다(11/21 옵마). 칸 바탕의 옅은 완료 색은 캡처대로. */
export const STATUS_TONE: Partial<Record<AppointmentStatus, 'positive' | 'critical'>> = {
  completed: 'positive',
  no_show: 'critical',
};
