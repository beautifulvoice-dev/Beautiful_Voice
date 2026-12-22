// 주간 보기(화면 설계서 W1, 디자인 HTML .wk·.tl). 웹: 시간 × 7일 격자(1시간 48px). 폰: 고른 하루 시간표(1시간 64px, 위 7일 띠는 WeekStrip).
// 웹: 날 칸을 담당자 수로 쪼개지 않는다 — 겹치는 예약·차단이 없으면 날 칸 전체 폭, 겹칠 때만 나란히(D-184, D-182 번복).
//   담당자가 2명 이상이면 카드 안에 담당자 이름을 적는다.
// 폰 하루 시간표: 담당자 수만큼 세로 줄로 나눈다. 미지정 예약은 담당자 2명 이상일 때 맨 오른쪽 "미지정" 열(옵마 11/27).
// 시술 칸 바로 아래에 정리 칸(rev.3.1 — 정리 시간은 시술 뒤).
// 자정을 넘는 예약은 날마다 잘라 그린다(segmentsForDay). 영업시간 밖·휴무일은 회색으로 덮는다(결정 S2).
// 빈 칸을 누르면 그 시각(15분 단위)으로 예약 넣기(W3)를 연다(설계서 W1 "빈 칸 누르기"). 담당자는 폰 줄 위치로만 정하고, 웹은 창에서 고른다(D-184).
import type { Closure } from '@bv/contracts';
import { Badge } from '@seed-design/react';
import { useEffect, useRef, type MouseEvent } from 'react';
import {
  dayStart,
  hoursBase,
  isClosedDay,
  isShown,
  offGridAppointments,
  outsideHours,
  overlapColumns,
  hasOverlap,
  segmentsForDay,
  shopTime,
  STATUS_TEXT,
  type CalendarAppointment,
  type CalendarData,
  type Segment,
  type CalendarBlock,
  UNASSIGNED_LANE,
} from '@/features/calendar/model';
import { cardName } from '@/features/calendar/bookingText';
import { blockPeriodText } from './BlockPanel';
import { cn } from '@/lib/utils';
import { CARD_FRAME, CARD_FRAME_BRAND, CARD_FRAME_CRITICAL, CARD_FRAME_DONE, CARD_FRAME_NEUTRAL, cleanupClass, KIND_CLASS, OVERLAP_CLASS, STATUS_CLASS, STATUS_TONE } from './styles';

const WEEKDAY = ['월', '화', '수', '목', '금', '토', '일'];
/** 0=월 … 6=일 */
const weekdayOf = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7;
const MIN = 60_000;
/** 칸 안 배지: 글자는 14px 그대로, 위아래 여백·높이만 줄여 1시간 칸(웹 48px)에 이름 + 배지가 들어가게. */
const CARD_BADGE = '!min-h-0 !py-0 !leading-[18px]';

/**
 * 설계서 §9.1 "가장 작은 글자 14px"의 예외 하나(카본 11/22 B안 승인): 캘린더 주 보기의 **작은 칸**만 글자 12px.
 * 작은 칸 = 웹에서 겹친 예약·차단과 나눠 반쪽 폭이 된 칸(D-184), 또는 높이가 maxHeightPx보다 낮은 칸. 그 밖의 칸·화면은 14px.
 * 판정 기준은 여기 한 곳에 둔다. 12px 클래스는 아래 두 상수에만 쓴다(test/font-size.test.ts가 이 둘만 허용).
 */
export const SMALL_CARD = { maxHeightPx: 48 } as const;
/**
 * 웹 담당자 칸(반쪽 칸) 최소 폭: 12px 굵은 이름 4글자(≈48px) + 칸 안 여백 14px, 배지(완료·노쇼·겹침 ≈ 40px)도 들어가는 폭.
 * 날 칸이 이보다 좁아지면 격자를 가로로 넘긴다(설계 D2) — 이름이 말줄임되거나 배지가 칸 밖으로 잘리지 않게(#70 리뷰).
 */
const TIME_COL_PX = 52;
export const WEB_LANE_MIN_PX = 64; // 48px = 웹 1시간 칸 높이. 이보다 낮으면(1시간 미만) 작은 칸
/** 웹 격자의 시간 눈금 열: 가로 스크롤에도 남고, 예약 칸(z 1~3)보다 위. */
const TIME_COLUMN = 'sticky left-0 z-10 bg-paper shadow-[1px_0_0_var(--line)]';
const SMALL_CARD_TEXT = 'text-xs leading-[15px]';
const SMALL_CARD_BADGE = '!text-xs !leading-[15px]';

interface Props {
  days: string[];
  data: CalendarData;
  today: string;
  /** 지금 시각(ms) — 오늘 칸에 빨간 줄. 테스트에서 고정한다. */
  now: number;
  onOpen: (a: CalendarAppointment) => void;
  openId?: string | null;
  editingId?: string | null;
  /** 담당자 이름. 웹은 이것이 있으면 카드 안에 담당자 이름을 적는다 — 매장 담당자가 2명 이상일 때만 넘긴다(D-184). 폰은 칸 머리·화면 읽기용. */
  staffName?: (id: string | null) => string;
  /** 빈 칸 누르기: 그 날, 그 날 0시부터 분(15분 단위), 담당자(폰에서 칸이 나뉘었을 때만 — 웹은 null, D-184). */
  onEmpty?: (date: string, minute: number, staffId: string | null) => void;
  /** 관리 불가 칸 누르기 → 보기·지우기(W4). 없으면 칸은 누를 수 없다. */
  onOpenBlock?: (b: CalendarBlock) => void;
  /** 폰 하루 시간표(디자인 .tl) — 1시간 64px, 시간 글자 "10:00". */
  phone?: boolean;
  /** 가로로 넘칠 때 처음에 보여 줄 날(주소의 날짜 — 기본은 오늘, 예약을 넣으면 그 날). */
  focusDate?: string;
}

/** 휴무 이름: 매주 휴무면 "정기 휴무", 그 밖은 "휴무"(디자인 "수 · 정기 휴무"). */
function closedLabel(date: string, closures: readonly Closure[]): string {
  const weekday = weekdayOf(date) + 1;
  return closures.some((c) => c.kind === 'weekly' && c.weekday === weekday) ? '정기 휴무' : '휴무';
}

export function WeekView({ days, data, today, now, onOpen, openId, editingId, staffName, onEmpty, onOpenBlock, phone = false, focusDate }: Props) {
  const hourPx = phone ? 64 : 48;
  const px = (min: number) => (min * hourPx) / 60;
  const byDay = days.map((d) => segmentsForDay(d, data));
  // 격자는 영업시간 ±1시간으로 고정한다. 그 밖으로 걸친 예약은 날 칸 위·아래 줄로 보인다(QA-05 A안, 옵마 12/13).
  const [h0, h1] = hoursBase(days, data.businessHours);
  const top = h0 * 60;
  const height = px((h1 - h0) * 60);
  const unassigned = byDay.some((segs) => segs.some((s) => s.staffId === UNASSIGNED_LANE));
  const staffLanes = [...new Set([
    ...data.staff.map((s) => s.id),
    ...data.appointments.filter(isShown).flatMap(({ staffId }) => staffId === null ? [] : [staffId]),
  ])];
  const lanes: (string | null)[] =
    staffLanes.length >= 2 ? [...staffLanes, ...(unassigned ? [UNASSIGNED_LANE] : [])] : staffLanes.length === 1 ? staffLanes : [null];
  // 담당자 칸이 여럿이면 7일이 화면보다 넓어 가로로 넘친다(설계 D2). 그때 오늘(또는 방금 예약을 넣은 날)이
  // 오른쪽 밖에 숨지 않게, 그 날 칸이 다 보이도록 가로로 밀어 둔다. 이미 보이면 그대로 둔다.
  // 담당자 칸 수가 바뀌어도(데이터가 늦게 오거나 담당자 필터를 바꾸면 격자 폭이 달라진다) 다시 맞춘다.
  const scroller = useRef<HTMLDivElement>(null);
  const weekKey = days.join();
  useEffect(() => {
    const box = scroller.current;
    const col = focusDate ? box?.querySelector<HTMLElement>(`[data-day="${focusDate}"]`) : null;
    if (!box || !col) return;
    const b = box.getBoundingClientRect(); const c = col.getBoundingClientRect();
    if (c.right > b.right) box.scrollLeft += c.right - b.right;
    else if (c.left < b.left + TIME_COL_PX) box.scrollLeft -= b.left + TIME_COL_PX - c.left;
  }, [focusDate, weekKey, lanes.length]);
  // 웹은 날 칸 하나에 담당자 구분 없이 예약·차단을 모아 겹칠 때만 나눈다(D-184).
  // 폰도 열이 하나면(담당자 0~1명) 미지정 예약이 같은 전체 폭 열에 그려지므로 한 열로 묶어 나눈다.
  const oneColumn = !phone || lanes.length === 1;
  const columnsByDay = byDay.map((segs) =>
    overlapColumns(oneColumn ? segs.map((s) => ({ ...s, staffId: null })) : segs, { withBlocks: !phone }));
  const appt = new Map(data.appointments.map((a) => [a.id, a]));
  const block = new Map(data.blocks.map((b) => [b.id, b]));
  const closed = days.map((d) => isClosedDay(d, data.closures));
  // 칸 사이 띄움(디자인): 웹은 바깥 3px·사이 2px, 폰은 바깥 4px·사이 6px.
  const [edge, gap] = phone ? [4, 6] : [3, 2];

  // 담당자 열 i(n개 중) 안을 겹친 예약 수(cols)만큼 다시 나눈다 = 날 칸을 n × cols 칸으로 본 k번째 칸.
  // 담당자 열의 경계·빈 칸 누르기(가로 위치 → 담당자)는 그대로다(카본 디자인 11/22).
  const horizontal = (staffId: string | null, sub = { col: 0, cols: 1 }) => {
    const i0 = staffId === null || oneColumn ? -1 : lanes.indexOf(staffId);
    const [i, n] = i0 < 0 ? [0, 1] : [i0, lanes.length];
    const k = i * sub.cols + sub.col;
    const m = n * sub.cols;
    const w = 100 / m;
    const l = k === 0 ? edge : gap / 2;
    const r = k === m - 1 ? edge : gap / 2;
    return { left: `calc(${k * w}% + ${l}px)`, width: `calc(${w}% - ${l + r}px)` };
  };
  const vertical = (from: number, to: number) => {
    const f = Math.max(from, top);
    const t = Math.min(to, h1 * 60);
    return f < t ? { top: px(f - top), height: px(t - f) } : null;
  };

  const empty = (d: string) => (e: MouseEvent<HTMLDivElement>) => {
    if (!onEmpty || e.target !== e.currentTarget) return;
    const box = e.currentTarget.getBoundingClientRect();
    const minute = top + Math.floor(((e.clientY - box.top) * 60) / hourPx / 15) * 15;
    const lane =
      phone && lanes.length > 1 ? lanes[Math.min(lanes.length - 1, Math.floor(((e.clientX - box.left) / box.width) * lanes.length))]! : null;
    onEmpty(d, minute, lane === UNASSIGNED_LANE ? null : lane);
  };

  const dayColumn = (d: string, i: number) => {
    const nowMin = (now - dayStart(d)) / MIN;
    const nowPos = d === today ? vertical(nowMin, nowMin + 1) : null;
    const segments = byDay[i]!;
    const careIds = new Set(segments.filter((s) => s.kind === 'care').map((s) => s.sourceId));
    const cleanupById = new Map(segments.filter((s) => s.kind === 'cleanup').map((s) => [s.sourceId, s]));
    return (
      <section
        key={d}
        aria-label={`${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일`}
        className={cn('relative', !phone && 'border-l border-line', !phone && closed[i] && 'bg-cal-closed')}
        style={{ height }}
      >
        {/* 영업시간 밖·휴무: 예약·차단보다 아래 층. 휴무일(웹)은 칸 전체가 회색이라 띠를 따로 깔지 않는다. */}
        {(closed[i] ? (phone ? [[0, 24 * 60] as [number, number]] : []) : outsideHours(d, data.businessHours)).map(([f, t]) => {
          const pos = vertical(f, t);
          return (
            pos && (
              <div key={`closed-${f}`} data-kind="closed" aria-hidden className={cn('absolute inset-x-0', KIND_CLASS.closed)} style={pos} />
            )
          );
        })}
        {!phone && closed[i] && (
          <span data-kind="closed" className="absolute inset-x-0 top-[40%] text-center text-sm font-semibold text-ink-subtle">
            {closedLabel(d, data.closures)}
          </span>
        )}
        {/* 시간 줄 */}
        {Array.from({ length: h1 - h0 - 1 }, (_, k) => (
          <div key={k} aria-hidden className="absolute inset-x-0 h-px bg-line" style={{ top: px((k + 1) * 60) }} />
        ))}
        {/* 빈 칸 누르기 층: 줄·회색 위, 예약·차단 아래 */}
        {onEmpty && <div aria-hidden data-kind="empty" className="absolute inset-0 cursor-pointer" onClick={empty(d)} />}
        {nowPos && (
          <div data-kind="now" aria-hidden className="pointer-events-none absolute inset-x-0 h-0.5 bg-cal-now" style={{ top: nowPos.top }}>
            <span className="absolute -top-[3px] -left-1 size-2 rounded-full bg-cal-now" />
          </div>
        )}
        {segments.map((s, k) => {
          if (s.kind === 'cleanup' && careIds.has(s.sourceId)) return null;
          // 웹: 여러 담당자 차단은 담당자마다 조각이 있지만 한 칸으로 그린다.
          if (!phone && s.kind === 'block' && segments.findIndex((o) => o.sourceId === s.sourceId) !== k) return null;
          return renderSegment(s, s.kind === 'care' ? cleanupById.get(s.sourceId) : undefined, columnsByDay[i]!.get(s.sourceId));
        })}
        {offGridStrip(d, 'before', offGrid[i]!.before)}
        {offGridStrip(d, 'after', offGrid[i]!.after)}
      </section>
    );
  };

  const offGrid = byDay.map((segs) => offGridAppointments(segs, [h0, h1]));
  // 영업시간 외 예약 줄: 격자 맨 위(이른 예약)·맨 아래(늦은 예약)에 겹쳐 둔다 — 보통 영업시간 ±1시간의 회색 칸 자리다. 누르면 예약 상세.
  const offGridStrip = (d: string, side: 'before' | 'after', ids: readonly string[]) => {
    const items = ids.map((id) => appt.get(id)!).sort((a, b) => a.startAt.localeCompare(b.startAt));
    if (!items.length) return null;
    // 높이는 회색 한 시간 칸까지 — 더 길면 안에서 밀어 본다. 영업시간 첫·끝 시각 줄과 그 카드를 덮지 않게(12/22 리허설 F3).
    return (
      <div role="group" aria-label={`${Number(d.slice(8, 10))}일 영업시간 ${side === 'before' ? '전' : '후'} 예약 ${items.length}건`}
        data-kind="off-grid" style={{ maxHeight: hourPx }} className={cn('absolute inset-x-0 z-[4] flex flex-col gap-px overflow-y-auto bg-surface/90 p-0.5 text-[13px] shadow-sm',
          side === 'before' ? 'top-0' : 'bottom-0')}>
        <span className="px-1 font-semibold text-ink-soft">{side === 'before' ? '▲' : '▼'} 영업시간 외 예약 {items.length}건</span>
        {items.map((a) => (
          <button key={a.id} type="button" onClick={() => onOpen(a)}
            className="flex min-w-0 gap-1 rounded px-1 py-0.5 text-left hover:bg-neutral-weak">
            <span className="shrink-0 tabular-nums">{shopTime(Date.parse(a.startAt))}</span>
            <b className="truncate font-bold text-ink">{cardName(a.customerName)}</b>
          </button>
        ))}
      </div>
    );
  };

  const renderSegment = (s: Segment, cleanup?: Segment, sub?: { col: number; cols: number }) => {
    const box = vertical(s.fromMin, s.toMin);
    if (!box) return null;
    const pos = { ...box, ...horizontal(s.staffId, sub) };
    const key = `${s.kind}-${s.sourceId}-${s.staffId ?? 'all'}`;
    // 작은 칸(SMALL_CARD): 웹에서 겹친 예약·차단과 나눈 칸이거나 낮은 칸이면 12px
    const half = (sub?.cols ?? 1) > 1;
    const small = (!phone && half) || box.height < SMALL_CARD.maxHeightPx;
    const fs = small ? SMALL_CARD_TEXT : 'text-sm leading-[1.3]';
    const badgeClass = cn(CARD_BADGE, small && SMALL_CARD_BADGE);
    if (s.kind === 'block') {
      const b = block.get(s.sourceId)!;
      const Tag = onOpenBlock ? 'button' : 'div';
      return (
        <Tag
          key={key}
          data-kind="block"
          {...(onOpenBlock ? { type: 'button' as const, onClick: () => onOpenBlock(b), 'aria-label': `관리 불가 시간 ${blockPeriodText(b)}${b.memo ? ` · ${b.memo}` : ''}` } : {})}
          className={cn('absolute flex flex-col gap-px text-left [&>*]:shrink-0 px-[7px] py-[5px]', fs, CARD_FRAME, CARD_FRAME_NEUTRAL, KIND_CLASS.block)}
          style={pos}
        >
          <b className="truncate font-bold text-ink">관리 불가{b.allStaff && lanes.length > 1 ? ' · 전체' : ''}</b>
          {b.memo && <span className="truncate">{b.memo}</span>}
        </Tag>
      );
    }
    const a = appt.get(s.sourceId)!;
    const cleanupBox = cleanup ? vertical(cleanup.fromMin, cleanup.toMin) : null;
    const editing = editingId === a.id;
    const active = editing || openId === a.id;
    const overlap = hasOverlap(a, data);
    const cardClass = cn(
      // 감싸는 칸은 z를 두지 않는다 — 정리 띠가 다른 예약의 시술 영역을 가리지 않게, 시술 버튼만 위로 올린다(#171 리뷰).
      'absolute',
      CARD_FRAME,
      overlap || a.status === 'no_show' ? CARD_FRAME_CRITICAL : a.status === 'completed' ? CARD_FRAME_DONE : CARD_FRAME_BRAND,
      active && 'z-[3] [--calendar-card-line-width:2px]',
    );
    const cleanupButton = (stripHeight: number) => {
      const end = shopTime(Date.parse(a.startAt) + (a.durationMin + a.cleanupMin) * MIN);
      const label = `정리 ${a.cleanupMin}분 · ${end}까지`;
      return (
        <button type="button" data-kind="cleanup" data-status={a.status} onClick={() => onOpen(a)}
          style={{ height: stripHeight }} title={label} aria-label={label} aria-description={a.customerName}
          className={cn('block w-full overflow-hidden truncate px-[7px] text-left text-[13px] leading-none', cleanupClass(a.status, overlap))}>
          {stripHeight >= 14 && `정리 ${a.cleanupMin}분`}
        </button>
      );
    };
    if (s.kind === 'cleanup') {
      return <div key={key} data-active={active || undefined} className={cardClass} style={pos}>{cleanupButton(box.height)}</div>;
    }
    const start = Date.parse(a.startAt);
    const tone = STATUS_TONE[a.status];
    const badges = (tone || overlap) && (
      <span className="flex shrink-0 gap-0.5">
        {tone && (
          <Badge.Root tone={tone} variant="weak" size="large" className={badgeClass}>
            <Badge.Label>{STATUS_TEXT[a.status]}</Badge.Label>
          </Badge.Root>
        )}
        {overlap && (
          <Badge.Root tone="critical" variant="weak" size="large" className={badgeClass}>
            <Badge.Label>겹침</Badge.Label>
          </Badge.Root>
        )}
      </span>
    );
    const editingLabel = editing && (
      <span className="order-first truncate rounded-sm bg-brand/10 px-0.5 font-semibold text-brand-text">수정 중</span>
    );
    const menu = a.menuName ?? '메뉴 없음';
    // 칸 모양(카본 디자인, 11/22 옵마):
    // - 폰 하루 시간표·웹 날 칸 전체 폭(넓은 칸): 1줄 = 이름 + 상태 배지, 2줄 = 메뉴 · 시각 한 줄(메뉴만 말줄임).
    // - 웹 겹쳐 나눈 칸(좁은 칸): 1줄 = 이름만(배지에 밀려 잘리지 않게), 2줄 = 예정이면 시작 시각, 완료·노쇼·겹침이면 배지.
    // - 웹 담당자 2명 이상: 2줄 맨 앞에 담당자 이름(D-184 — 칸 위치로 담당자를 알 수 없다).
    // 어느 경우든 줄바꿈 없이, 칸 높이를 넘는 줄은 칸 안에서 잘린다(overflow-hidden).
    const wide = phone ? true : !half;
    const staffLabel = !phone && staffName && (
      <span data-part="staff" className="min-w-0 shrink truncate text-ink-soft">{staffName(a.staffId)}{'\u00a0·\u00a0'}</span>
    );
    const timeText = phone ? shopTime(start) : `${shopTime(start)}–${shopTime(start + a.durationMin * MIN)}`;
    return (
      <div key={key} data-editing={editing || undefined} data-active={active || undefined} className={cardClass}
        style={{ ...pos, height: box.height + (cleanupBox?.height ?? 0) }}>
        <button
          type="button"
          data-kind="care"
          data-status={a.status}
          data-overlap={overlap || undefined}
          onClick={() => onOpen(a)}
          className={cn(
            // 세로로 줄을 쌓고(flex-col), 칸 높이에 다 못 들어가는 줄은 옆 열로 넘겨(flex-wrap + 줄 폭 100%) 칸 밖에서 통째로 숨긴다 —
            // 반쯤 잘린 배지·글자가 보이지 않게. 첫 줄(이름)은 늘 첫 열에 남는다.
            '@container relative flex w-full flex-col flex-wrap content-start gap-x-4 gap-y-px overflow-hidden px-[7px] py-1 text-left [&>*]:w-full [&>*]:shrink-0',
            overlap && !active ? 'z-[2]' : 'z-[1]',
            fs,
            STATUS_CLASS[a.status] ?? KIND_CLASS.care,
            overlap && OVERLAP_CLASS,
          )}
          style={{ height: box.height }}
        >
          {lanes.length > 1 && staffName && phone && <span className="sr-only">{staffName(a.staffId)} · </span>}
          {wide ? (
            <>
              {/* 칸 폭 8rem 이상: 이름 옆에 배지. 그보다 좁으면 배지는 따로 아랫줄 — 이름이 배지에 밀려 잘리지 않고,
                  칸 높이에 못 들어가면 그 줄이 통째로 숨는다(반쯤 잘린 배지 없음). 폰 칸은 늘 8rem보다 넓다. */}
              <span data-part="name" className="flex min-w-0 items-center gap-1 whitespace-nowrap">
                <b className="min-w-0 truncate font-bold text-ink">{cardName(a.customerName)}</b>
                {badges && <span className="hidden shrink-0 @[8rem]:flex">{badges}</span>}
              </span>
              {badges && <span className="flex @[8rem]:hidden">{badges}</span>}
              {/* 메뉴만 말줄임. 시각은 칸 폭이 9rem 이상일 때(폰·넓은 웹) — 좁은 웹 칸은 시각이 격자 위치로 보이므로 메뉴를 남긴다. */}
              {editingLabel || (
                <span data-part="menu-time" className="flex min-w-0 whitespace-nowrap">
                  {staffLabel}
                  <span className="min-w-0 truncate">{menu}</span>
                  <span className={cn('shrink-0 tabular-nums', !phone && 'hidden @[9rem]:inline')}>{`\u00a0· ${timeText}`}</span>
                </span>
              )}
            </>
          ) : (
            <>
              <b data-part="name" className="truncate font-bold whitespace-nowrap text-ink">
                {cardName(a.customerName)}
              </b>
              <span className={cn('flex min-w-0 items-center gap-0.5 whitespace-nowrap', editing && 'order-first')}>
                {!editingLabel && staffLabel}
                {/* 예정이면 시작 시각, 완료·노쇼·겹침이면 배지만(좁은 칸에 둘 다 넣으면 시각이 "1…"로 잘린다) */}
                {editingLabel || (badges || <span className="truncate tabular-nums">{shopTime(start)}</span>)}
                <span className="sr-only"> · {menu}</span>
              </span>
            </>
          )}
        </button>
        {cleanupBox && cleanupButton(cleanupBox.height)}
      </div>
    );
  };

  if (phone) {
    // 폰 하루 시간표: 날짜는 위 7일 띠에 있으므로 머리엔 담당자별 칸 이름만(2명 이상일 때)
    return (
      <div className="isolate">
        {lanes.length > 1 && (
          <div
            role="row"
            className="grid gap-1.5 border-b border-line pt-1.5 pr-3.5 pb-1.5 pl-3 text-sm font-bold text-ink-soft"
            style={{ gridTemplateColumns: `40px repeat(${lanes.length}, minmax(0, 1fr))` }}
          >
            <span />
            {lanes.map((id) => (
              <span key={id} role="columnheader">
                {id === UNASSIGNED_LANE ? '미지정' : staffName?.(id) ?? data.staff.find((st) => st.id === id)?.name ?? '담당자 미상'}
              </span>
            ))}
          </div>
        )}
        <div className="relative mt-2.5 mr-3.5 ml-3" style={{ height }}>
          {Array.from({ length: h1 - h0 }, (_, k) => (
            <span
              key={k}
              aria-hidden
              className="absolute left-0 w-9 -translate-y-1/2 text-right text-sm text-ink-subtle tabular-nums"
              style={{ top: px(k * 60) }}
            >
              {String(h0 + k).padStart(2, '0')}:00
            </span>
          ))}
          <div aria-hidden className="absolute top-0 right-0 left-10 h-px bg-line" />
          <div className="absolute inset-y-0 right-0 left-10">{dayColumn(days[0]!, 0)}</div>
        </div>
      </div>
    );
  }

  return (
    // isolate: 칸 안의 z-index(예약·지금 줄)가 머리줄·아래 탭과 겨루지 않게 이 표 안에 가둔다.
    <div ref={scroller} className="isolate overflow-x-auto rounded-2xl border border-line">
      {/* 7일이면 768~1279px에서 가로로 넘긴다(설계 D2). */}
      <div
        className="grid min-w-[640px]"
        style={{
          gridTemplateColumns: `${TIME_COL_PX}px repeat(${days.length}, minmax(${lanes.length > 1 ? lanes.length * WEB_LANE_MIN_PX + 8 : 0}px, 1fr))`,
        }}
      >
        {/* 시간 눈금 열(빈 머리 칸 포함)은 가로로 넘겨도 왼쪽에 붙어 있다(QA-08). 오른쪽 선은 첫 날 칸의 왼쪽 선 자리에 겹쳐 그린다. */}
        <div className={cn('border-b border-line', TIME_COLUMN)} />
        {days.map((d, i) => (
          <div
            key={d}
            data-day={d}
            role="columnheader"
            aria-current={d === today ? 'date' : undefined}
            className={cn('grid border-b border-l border-line px-2 py-2.5 text-sm text-ink-soft', closed[i] && 'bg-cal-closed')}
          >
            <span>
              {WEEKDAY[weekdayOf(d)]}
              {d === today ? ' · 오늘' : closed[i] ? ` · ${closedLabel(d, data.closures)}` : ''}
            </span>
            <b className={cn('text-lg text-ink tabular-nums', d === today && 'text-brand-text')}>{Number(d.slice(8, 10))}</b>
          </div>
        ))}

        {/* 시간 눈금 "09" */}
        <div className={cn('relative', TIME_COLUMN)} style={{ height }}>
          {Array.from({ length: h1 - h0 }, (_, k) => (
            <span
              key={k}
              className="absolute right-2 -translate-y-1/2 text-sm text-ink-subtle tabular-nums"
              style={{ top: k === 0 ? 8 : px(k * 60) }}
            >
              {String(h0 + k).padStart(2, '0')}
            </span>
          ))}
        </div>
        {days.map(dayColumn)}
      </div>
    </div>
  );
}
