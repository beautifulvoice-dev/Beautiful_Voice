// A6 날짜 다시 읽기(ST-M4-21) — 모델이 옮겨 적은 whenText("다음주 화요일 오후 3시")를 서버 규칙으로 날짜·시각으로 바꾼다.
// 모델의 date·time과 다르면 카드에 timeCheck를 붙여 원장이 고르게 한다. 못 읽으면 null(모델 값을 그대로 둔다).
// 기준은 받은 시각의 매장 현지 날짜(절대 규칙 7). 주는 월요일에 시작한다.

export interface WhenParts {
  /** 매장 현지 날짜 YYYY-MM-DD. */
  date: string | null;
  /** 매장 현지 시각 HH:mm. */
  time: string | null;
}

const WEEKDAYS = '월화수목금토일';
// 긴 말부터 본다("내일모레"가 "내일"로 읽히지 않게).
const RELATIVE: Record<string, number> = { 내일모레: 2, 오늘: 0, 금일: 0, 내일: 1, 명일: 1, 모레: 2, 글피: 3 };

/** 그 시각의 매장 현지 날짜·시각. */
export function localParts(at: Date, timeZone: string): { date: string; time: string; isoWeekday: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const isoWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday!) + 1;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, isoWeekday };
}

/** 매장 현지 날짜·시각 → UTC 시각. 서머타임이 있는 시간대도 그 날의 오프셋으로 맞춘다. */
export function fromLocal(date: string, time: string, timeZone: string): Date {
  const guess = new Date(`${date}T${time}:00Z`);
  for (let i = 0; i < 2; i += 1) {
    const seen = localParts(guess, timeZone);
    const drift = Date.parse(`${seen.date}T${seen.time}:00Z`) - Date.parse(`${date}T${time}:00Z`);
    if (drift === 0) break;
    guess.setTime(guess.getTime() - drift);
  }
  return guess;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * whenText를 읽는다. 읽은 것만 채운다.
 * ASSUMPTION: 오전·오후 없이 1~7시는 오후로 본다(에스테틱 영업시간). 요일만 말했는데 오늘과 같은 요일이면 모호해 날짜를 비운다.
 */
export function readWhen(whenText: string | null, receivedAt: Date, timeZone: string): WhenParts {
  if (!whenText) return { date: null, time: null };
  const text = whenText.normalize('NFKC');
  const today = localParts(receivedAt, timeZone);
  return { date: readDate(text, today.date, today.isoWeekday), time: readTime(text) };
}

function readDate(text: string, today: string, isoWeekday: number): string | null {
  const year = Number(today.slice(0, 4));
  const md = /(\d{1,2})\s*월\s*(\d{1,2})\s*일|(?<![\d:])(\d{1,2})\/(\d{1,2})(?![\d:])/.exec(text);
  if (md) {
    const m = Number(md[1] ?? md[3]);
    const d = Number(md[2] ?? md[4]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const pick = (y: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    // 이미 지난 날짜(한 달 넘게 전)는 내년으로 본다.
    return pick(pick(year) < addDays(today, -31) ? year + 1 : year);
  }
  for (const [word, offset] of Object.entries(RELATIVE)) if (text.includes(word)) return addDays(today, offset);
  const after = /(\d{1,2})\s*일\s*(?:뒤|후)/.exec(text);
  if (after) return addDays(today, Number(after[1]));
  const dayOnly = readDayOnly(text, today);
  const weekday = /(이번\s*주|금주|다음\s*주|담주|차주|다다음\s*주)?\s*([월화수목금토일])\s*요일/.exec(text);
  if (weekday) {
    const target = WEEKDAYS.indexOf(weekday[2]!) + 1;
    // "22일 화요일": 숫자와 요일이 맞으면 숫자가 그 날이다. 어긋나면 아래 요일 계산으로 두어 모델이 숫자를 고르면 시각 확인이 붙는다.
    if (dayOnly !== null && (new Date(`${dayOnly}T00:00:00Z`).getUTCDay() || 7) === target) return dayOnly;
    const thisMonday = addDays(today, 1 - isoWeekday);
    const prefix = weekday[1]?.replace(/\s/g, '') ?? '';
    if (prefix === '다다음주') return addDays(thisMonday, 14 + target - 1);
    if (['다음주', '담주', '차주'].includes(prefix)) return addDays(thisMonday, 7 + target - 1);
    if (['이번주', '금주'].includes(prefix)) return addDays(thisMonday, target - 1);
    if (target === isoWeekday) return dayOnly === null ? null : addDays(today, 7);
    return addDays(today, (target - isoWeekday + 7) % 7);
  }
  return dayOnly;
}

/** 달 없이 말한 "22일". 이미 지난 날이면 다음 달로 본다. */
function readDayOnly(text: string, today: string): string | null {
  const [year, month] = today.split('-').map(Number) as [number, number];
  const match = /(?<![\d월\/])(\d{1,2})\s*일(?!\s*(?:뒤|후|간|동안))/.exec(text);
  if (!match) return null;
  const d = Number(match[1]);
  if (d < 1 || d > 31) return null;
  const thisMonth = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (thisMonth >= today) return thisMonth;
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
  return `${next}-${String(d).padStart(2, '0')}`;
}

function readTime(text: string): string | null {
  const clock = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/.exec(text);
  if (clock) return `${clock[1]!.padStart(2, '0')}:${clock[2]}`;
  const spoken = /(오전|아침|오후|낮|저녁|밤)?\s*(\d{1,2})\s*시(?:\s*(반)|\s*(\d{1,2})\s*분)?/.exec(text);
  if (!spoken) return null;
  let hour = Number(spoken[2]);
  if (hour < 1 || hour > 24) return null;
  const minute = spoken[3] ? 30 : spoken[4] ? Number(spoken[4]) : 0;
  if (minute > 59) return null;
  const half = spoken[1];
  if ((half === '오후' || half === '저녁' || half === '밤') && hour < 12) hour += 12;
  else if (half === '낮' && hour < 7) hour += 12;
  else if (half === undefined && hour >= 1 && hour <= 7) hour += 12;
  else if ((half === '오전' || half === '아침') && hour === 12) hour = 0;
  if (hour === 24) hour = 0;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
