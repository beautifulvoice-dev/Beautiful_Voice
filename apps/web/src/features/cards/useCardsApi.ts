// 예약·문의 카드 창구 고르기: 주입(테스트) → 가짜 모드면 메모리 → 실제 모드는 null(설계 20 D13).
// null이면 홈이 예약·문의 카드를 보이지 않는다 — 서버가 먼저 배포돼도 수락할 수 없는 카드를 원장에게 보이지 않게.
import { useCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { FAKE_API } from '@/lib/apiMode';
import type { CardsApi } from './api';
import { createMockCards, type MockCards } from './mockApi';

// 가짜 모드에서만 캘린더 가짜 저장소를 가져온다. FAKE_API는 빌드 때 정해지는 상수라 훅 호출 순서가 바뀌지 않는다.
const useFakeCalendar: () => CalendarApi | null = FAKE_API ? useCalendarApi : () => null;

let fakeCalendar: CalendarApi | null = null;
let fake: MockCards | null = null;
/** 가짜 홈 목록(useActionsApi)과 가짜 수락이 같은 저장소를 본다. */
export const fakeCards = (): MockCards => (fake ??= createMockCards(() => fakeCalendar));

export function useCardsApi(injected?: CardsApi | null): CardsApi | null {
  const calendar = useFakeCalendar();
  if (injected !== undefined) return injected;
  if (!FAKE_API) return null; // shortcut: 실제 수락 구현은 S05 계약 뒤 F01-c에서 붙인다.
  fakeCalendar = calendar;
  return fakeCards();
}

/** 수락 전 고친 시각의 경고 미리 보기(캘린더 preview-warnings): 주입(테스트) → 가짜 모드면 가짜 캘린더 → 실제 모드는 카드와 함께 F01-c에서. */
export function useCardPreview(injected?: CalendarApi['previewWarnings'] | null): CalendarApi['previewWarnings'] | null {
  const calendar = useFakeCalendar();
  if (injected !== undefined) return injected;
  return calendar ? calendar.previewWarnings : null;
}
