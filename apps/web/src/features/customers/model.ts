// 고객 화면(C-03)이 쓰는 데이터 모양과 표시 규칙.
// 고객 필드는 @bv/customers와 같다: 이름(필수)·전화·메모·생년월일·거주지(BEA-172, 명세 1 §2.3).
// rev.3.1: 거주지는 neighborhood(화면 이름 "거주지"), 특이사항은 누적 기록으로 — memo·address는 단계적 폐기(설계 D10).
import { nameKey, type CustomerValues } from '@bv/customers';

export interface Customer extends CustomerValues {
  id: string;
  /** 실제 API의 행 버전 — 고칠 때 그대로 보낸다(계약 #42 동시 수정). 가짜 저장소는 비워 둔다. */
  version?: number;
  /** false = 비활성(숨김) 고객. 새 예약에 고를 수 없다(설계 04 D3). */
  active?: boolean;
  /** 문자 수신 거부(rev.3.1 §4.1). */
  smsOptOut?: boolean;
  /** 서버가 번호로 계산. landline이면 "문자 수신 불가 번호"(디자인 §3.3 배지). */
  phoneKind?: 'mobile' | 'landline' | null;
}

/**
 * 예약 상태 5종(명세 1 §2.2). 방문 기록은 예약 상태로 표현한다.
 * 완료·노쇼는 원장이 직접 표시한다 — 시간이 지났다고 자동으로 완료되지 않는다.
 */
export type VisitStatus = 'scheduled' | 'completed' | 'cancelled' | 'no_show' | 'voided';

/**
 * 방문 기록의 차감 한 건(M6-R13, 서버 GET …/appointments?when=past의 deductions). amount는 양수(원 또는 회).
 * cancelled = 24시간 되돌리기로 차감취소됨 — 지갑만 복구하고 방문 기록은 남는다(M6-R30).
 */
export interface VisitDeduction {
  entryId: string;
  unitType: 'amount' | 'sessions';
  /** 횟수권 이름. 선불금이면 null. */
  passName: string | null;
  amount: number;
  cancelled: boolean;
}

export interface Visit {
  id: string;
  startsAt: string;
  /** 메뉴 없는 예약이면 null. */
  menu: string | null;
  status: VisitStatus;
  /** 지난 방문의 차감(가짜 저장소 씨앗에서는 빼도 된다 — 없음 = []). */
  deductions?: VisitDeduction[];
}

/** 고객 상세 예약 칸의 두 목록(서버 when): 예정(시작이 지금 이후인 예정) · 지난(시작이 지금 이전, 무효 제외). */
export type VisitScope = 'upcoming' | 'past';

export const VISIT_STATUS_TEXT: Record<Exclude<VisitStatus, 'voided'>, string> = {
  scheduled: '예정',
  completed: '완료',
  cancelled: '취소',
  no_show: '노쇼',
};

/**
 * 서버(GET …/appointments?when)와 같은 나누기 — 가짜 저장소가 쓴다.
 * upcoming: 예정이고 시작이 지금 이후, 가까운 순. past: 시작이 지금 이전(무효 제외), 최근 순.
 */
export function visitsOf(visits: readonly Visit[], scope: VisitScope, now: number = Date.now()): Visit[] {
  const at = (v: Visit) => Date.parse(v.startsAt);
  const shown = scope === 'upcoming'
    ? visits.filter((v) => v.status === 'scheduled' && at(v) > now).sort((a, b) => at(a) - at(b))
    : visits.filter((v) => v.status !== 'voided' && at(v) <= now).sort((a, b) => at(b) - at(a));
  return shown.map((v) => (scope === 'past' ? { ...v, deductions: v.deductions ?? [] } : v));
}

/** 누적 기록 한 줄(rev.3.1 §4.1). 쓰기만 — 고치거나 지우지 않는다. */
export interface CustomerNote {
  id: string;
  content: string;
  createdAt: string;
}

const seoulNoteTime = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
});
/** 기록 시각 — 디자인 "11월 18일(수) 오후 4:15"(매장 시간대, 절대 규칙 7). */
export function formatNoteTime(iso: string): string {
  const parts = Object.fromEntries(seoulNoteTime.formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return `${parts.month} ${parts.day}일(${parts.weekday}) ${parts.dayPeriod} ${parts.hour}:${parts.minute}`;
}

/** 고객 목록 한 줄: 고객 + 지갑 요약(서버 목록 쿼리가 함께 싣는다, 줄마다 지갑 요청 없음). */
export interface CustomerListItem extends Customer {
  /** 선불 잔액(원). 음수면 빨간 경고(M6-R14). */
  prepaidBalance: number;
  /** 대표 횟수권과 남은 횟수. 없으면 null. */
  primaryPass: { name: string; remainingSessions: number } | null;
}

/** 고객 상세. 예약·방문 이력은 따로 읽는다(listVisits) — 이력이 늦거나 실패해도 고객 칸은 보인다. */
export type CustomerDetail = Customer;

// 표시는 매장 시간대 기준(절대 규칙 7). 2A는 서울 고정(#19 결정).
const seoulDateTime = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
export const formatDateTime = (iso: string) => seoulDateTime.format(new Date(iso));

/** 숫자만 저장된 번호를 읽기 쉽게: 01000000001 → 010-0000-0001, 0200000000 → 02-0000-0000. */
export function formatPhone(digits: string): string {
  if (digits.startsWith('02')) return digits.replace(/^(02)(\d{3,4})(\d{4})$/, '$1-$2-$3');
  return digits.replace(/^(\d{3})(\d{3,4})(\d{4})$/, '$1-$2-$3');
}

/** 생년월일 "1990-02-28" → "1990년 2월 28일". 날짜 문자열을 그대로 읽어 시간대에 흔들리지 않게 한다. */
export function formatBirthdate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${y}년 ${m}월 ${d}일`;
}

const seoulYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
/** 매장 날짜 기준 오늘 "YYYY-MM-DD"(절대 규칙 7, 서울 고정). 생년월일 달력의 끝 날짜로 쓴다. */
export const shopToday = (now: Date = new Date()) => seoulYmd.format(now);

const INITIALS = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
/** 이름의 초성 줄(서버 055 crm.hangul_initials와 같은 규칙): 완성형 음절은 초성 자모로, 띄어쓰기는 지우고, 나머지는 소문자. */
export function hangulInitials(text: string): string {
  return [...text.toLowerCase().replace(/\s/gu, '')]
    .map((ch) => {
      const code = ch.codePointAt(0)! - 0xac00;
      return code >= 0 && code <= 0xd7a3 - 0xac00 ? INITIALS[Math.floor(code / 588)] : ch;
    })
    .join('');
}

/** 검색어로 찾은 고객이 이름은 안 맞고 동네로만 맞았는가 — 목록 줄에 동네를 덧붙여 왜 나왔는지 보인다(설계 D6). */
export function foundByNeighborhood(customer: { name: string; neighborhood?: string | null }, query: string): boolean {
  const q = nameKey(query);
  if (!q || !customer.neighborhood || nameKey(customer.name).includes(q)) return false;
  return nameKey(customer.neighborhood).includes(q);
}
