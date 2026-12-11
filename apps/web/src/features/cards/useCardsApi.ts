// 예약·문의 카드 창구 고르기: 주입(테스트) → 가짜 모드면 메모리 → 아니면 실제 API(S05).
// 실제 모드에서 카드를 보이게 하는 것은 서버 목록이다 — 서버가 예약·문의 카드를 내려 주기 전에는 아무것도 보이지 않는다.
import { useCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { FAKE_API } from '@/lib/apiMode';
import { http } from '@/lib/http';
import type { CardsApi } from './api';
import { createHttpCardsApi } from './httpApi';
import { createMockCards, type MockCards } from './mockApi';

// 가짜 모드에서만 캘린더 가짜 저장소를 가져온다. FAKE_API는 빌드 때 정해지는 상수라 훅 호출 순서가 바뀌지 않는다.
const useFakeCalendar: () => CalendarApi | null = FAKE_API ? useCalendarApi : () => null;

const httpCards = createHttpCardsApi(http);
let fakeCalendar: CalendarApi | null = null;
let fake: MockCards | null = null;
/** 가짜 홈 목록(useActionsApi)과 가짜 수락이 같은 저장소를 본다. */
export const fakeCards = (): MockCards => (fake ??= createMockCards(() => fakeCalendar));

export function useCardsApi(injected?: CardsApi | null): CardsApi | null {
  const calendar = useFakeCalendar();
  if (injected !== undefined) return injected;
  if (!FAKE_API) return httpCards;
  fakeCalendar = calendar;
  return fakeCards();
}

/** 수락 전 고친 시각의 경고 미리 보기(캘린더 preview-warnings): 주입(테스트) → 가짜 모드면 가짜 캘린더 → 실제 모드는 null(카드 미리 보기 연결 전). */
export function useCardPreview(injected?: CalendarApi['previewWarnings'] | null): CalendarApi['previewWarnings'] | null {
  const calendar = useFakeCalendar();
  if (injected !== undefined) return injected;
  return calendar ? calendar.previewWarnings : null;
}
