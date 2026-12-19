// A8 네이버 알림 규칙 읽기 — 모델을 부르지 않고 정해진 문장 꼴로 읽는다(명세 2.5절, 결정 1-1, #103).
// 선별(screening)이 'naver_rules'로 넘긴 알림만 온다(리포트·리뷰는 이미 닫힘).
// - 꼴: "○○○님, 시술, 2026.12.21.(월) 오후 6:00, 새로운 예약이 접수/확정되었습니다." · "[예약확정] 12월 21일 (월) 오후 06:00 …" · 제목 "예약신청"
// - 해가 없는 날짜는 받은 시각에 가장 가까운 해로 읽고, 받은 날에서 180일 넘게 떨어지면 읽기 실패(N-R1, DEC-209)
// - 날짜·시각이 없으면 no_slot(→ context + naver_without_slot). 꼴에 맞지 않으면 unknown(→ 모델 판정, 결과는 늘 카드)
// ASSUMPTION: 변경·취소 문구는 실기기 확인 전(허브 ISS-262-03)이라 "예약이 변경/취소되었습니다" 꼴만 읽는다. 옛 시각은 읽지 않는다.
// - 예약 번호("예약번호 1234567", "예약번호: 2026…")가 보이면 같이 읽는다. 실행기가 네이버 관리 화면에서 번호로 찾는다(#314·#315, #332 리뷰).
// ASSUMPTION: 번호 꼴은 실기기 확인 전이라 "예약번호"(띄어쓰기·콜론 허용) 뒤 숫자·영문·하이픈 덩어리를 다 읽고, 4~64자일 때만 쓴다. 아니면 null(날짜·시각으로 찾음).
// - 상태(신청·확정·변경·취소)는 정해진 자리에서만 읽는다(#332 리뷰): ① 시각 뒤의 상태 문장("예약이 확정되었습니다") ② 본문 맨 앞 [예약확정] 표식
//   ③ 제목의 표식. 시술 이름 같은 본문 중간의 "예약확정" 글자로는 정하지 않는다 — 신청이 확정으로 읽혀 승인 전 예약이 생기지 않게.
// ASSUMPTION: 매장 시간대는 Asia/Seoul(+09:00, 서머타임 없음). 다른 시간대 매장은 아직 없다.

export type NaverKind = 'request' | 'confirmed' | 'changed' | 'cancelled';

export type NaverReading =
  | { result: 'slot'; kind: NaverKind; name: string | null; menu: string | null; startAt: string; bookingRef: string | null }
  | { result: 'no_slot' }
  | { result: 'unknown'; why: 'no_kind' | 'bad_date' | 'far_date' };

export const NAVER_DATE_LIMIT_DAYS = 180;
const DAY_MS = 86_400_000;
const KST_MS = 9 * 3_600_000;

const MARKS: Record<string, NaverKind> = { 예약확정: 'confirmed', 예약취소: 'cancelled', 예약변경: 'changed', 예약신청: 'request' };
const SENTENCES: Record<string, NaverKind> = { 확정: 'confirmed', 취소: 'cancelled', 변경: 'changed', 접수: 'request' };
const SENTENCE = /예약이\s*(확정|취소|변경|접수)되었습니다/;
const LEAD_MARK = /^\s*\[\s*(예약확정|예약취소|예약변경|예약신청)\s*\]/;
const LABEL_MARK = /예약확정|예약취소|예약변경|예약신청/;
const FULL_DATE = /(\d{4})\s*[.\-/]\s*(\d{1,2})\s*[.\-/]\s*(\d{1,2})\.?/;
const SHORT_DATE = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
const TIME = /(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2})/;
const BOOKING_REF = /예약\s*번호\s*[:：]?\s*([A-Za-z0-9-]+)/;

export function readNaverNotification(label: string, text: string, receivedAt: Date): NaverReading {
  const whole = `${label} ${text}`;
  const date = FULL_DATE.exec(text) ?? SHORT_DATE.exec(text);
  const afterDate = date ? date.index + date[0].length : 0;
  const time = date ? TIME.exec(text.slice(afterDate)) : null;
  // 시각을 못 찾으면 상태 문장은 본문 어디서든 본다(결과는 bad_date·no_slot이라 예약을 만들지 않는다).
  const tail = time ? text.slice(afterDate + time.index + time[0].length) : text;
  const kind = readKind(label, text, tail);
  if (!date || !time) return kind ? { result: 'unknown', why: 'bad_date' } : { result: 'no_slot' };
  if (!kind) return { result: 'unknown', why: 'no_kind' };

  const clock = toClock(time[1], Number(time[2]), Number(time[3]));
  if (!clock) return { result: 'unknown', why: 'bad_date' };
  const startMs = date.length === 4
    ? kstMs(Number(date[1]), Number(date[2]), Number(date[3]), clock)
    : nearestYear(Number(date[1]), Number(date[2]), clock, receivedAt);
  if (startMs === null) return { result: 'unknown', why: 'bad_date' };
  if (Math.abs(startMs - receivedAt.getTime()) > NAVER_DATE_LIMIT_DAYS * DAY_MS) return { result: 'unknown', why: 'far_date' };

  const { name, menu } = nameAndMenu(text, date.index);
  const ref = BOOKING_REF.exec(whole)?.[1];
  const bookingRef = ref && ref.length >= 4 && ref.length <= 64 ? ref : null;
  return { result: 'slot', kind, name, menu, startAt: new Date(startMs).toISOString(), bookingRef };
}

/** 상태: 시각 뒤 상태 문장 → 본문 맨 앞 [표식] → 제목 표식. 본문 중간(시술 이름 등)의 표식 글자는 보지 않는다. */
function readKind(label: string, text: string, tail: string): NaverKind | undefined {
  const sentence = SENTENCE.exec(tail)?.[1];
  if (sentence) return SENTENCES[sentence];
  const lead = LEAD_MARK.exec(text)?.[1] ?? LABEL_MARK.exec(label)?.[0];
  return lead ? MARKS[lead] : undefined;
}

/** "○○○님, 시술, 날짜" 꼴에서 이름·시술. 꼴이 아니면 둘 다 null(이름 없는 알림, N-R2 짝짓기 대상). */
function nameAndMenu(text: string, dateAt: number): { name: string | null; menu: string | null } {
  const head = text.slice(0, dateAt).replace(/^\s*\[[^\]]*\]\s*/, '');
  const match = /^\s*([^,\s][^,]{0,39}?)\s*님\s*,\s*(?:([^,]{1,40}?)\s*,\s*)?$/.exec(head);
  if (!match) return { name: null, menu: null };
  return { name: match[1]!.trim(), menu: match[2]?.trim() || null };
}

function toClock(half: string | undefined, hour: number, minute: number): { hour: number; minute: number } | null {
  if (minute > 59) return null;
  if (half === undefined) return hour <= 23 ? { hour, minute } : null;
  if (hour < 1 || hour > 12) return null;
  return { hour: (hour % 12) + (half === '오후' ? 12 : 0), minute };
}

function kstMs(year: number, month: number, day: number, clock: { hour: number; minute: number }): number | null {
  const ms = Date.UTC(year, month - 1, day, clock.hour, clock.minute) - KST_MS;
  const back = new Date(ms + KST_MS);
  return back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day ? ms : null;
}

function nearestYear(month: number, day: number, clock: { hour: number; minute: number }, receivedAt: Date): number | null {
  const year = new Date(receivedAt.getTime() + KST_MS).getUTCFullYear();
  const options = [year - 1, year, year + 1].map((y) => kstMs(y, month, day, clock)).filter((ms): ms is number => ms !== null);
  if (options.length === 0) return null;
  return options.reduce((best, ms) => (Math.abs(ms - receivedAt.getTime()) < Math.abs(best - receivedAt.getTime()) ? ms : best));
}
