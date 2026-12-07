import { ApiError } from './api-error';

const MAX_RANGE_DAYS = 42;
const DAY_MS = 86_400_000;
// ASSUMPTION: 캘린더는 매장 시간대(crm.shop.timezone, 기본 Asia/Seoul)를 읽지 않고 서울(+9, 서머타임 없음)로 고정해 계산한다.
// shortcut: 서울이 아닌 매장이 생기면(절대 규칙 7) 기간 계산이 crm.shop.timezone을 읽도록 연결한다.
const SHOP_OFFSET_MS = 9 * 60 * 60_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayNumber(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.getTime() / DAY_MS;
}

/** 매장 날짜 양 끝을 포함하는 조회 기간을 실제 시각의 반열린 구간으로 바꾼다. */
export function readCalendarRange(from: unknown, to: unknown): { from: string; to: string; start: Date; end: Date } {
  const [first, last] = [dayNumber(from), dayNumber(to)];
  if (first === null || last === null || last < first || last - first + 1 > MAX_RANGE_DAYS) {
    throw new ApiError(400, 'INVALID_RANGE', `조회 기간은 매장 날짜 from~to(양 끝 포함) 1~${MAX_RANGE_DAYS}일이어야 합니다.`);
  }
  return { from: from as string, to: to as string, start: new Date(first * DAY_MS - SHOP_OFFSET_MS), end: new Date((last + 1) * DAY_MS - SHOP_OFFSET_MS) };
}
