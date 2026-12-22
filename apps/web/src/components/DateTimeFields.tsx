// SEED 날짜·시각 칸 — 처음엔 예약 넣기(W3, 11/22 옵마 결정)에서 만들었고, 생년월일·휴무 날짜·영업시간도 같이 쓴다(멘토링 12/01 "캘린더와 맞추기").
// 키보드로 치지 않고 누르기만. 날짜 = 달력 팝업(SEED DatePicker). 시각 = 정해진 목록 — 폰은 SEED WheelPicker, 웹은 펼치는 목록(SEED Select).
import { ActionButton, DatePicker, dateOnOrAfter, dateOnOrBefore, Popover, Select, WheelPicker, type DatePickerConstraint } from '@seed-design/react';
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { shortDate } from '@/features/calendar/bookingText';
import { cn } from '@/lib/utils';

/** 입력 칸처럼 보이는 누르는 칸(SEED TextField large와 같은 높이·테두리). */
const fieldButton =
  'flex h-[52px] w-full items-center justify-between gap-2 rounded-[10px] border border-control-line bg-surface px-4 text-left text-base tabular-nums';

const toPicker = (iso: string) => ({ year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8, 10)) });
const fromPicker = (d: { year: number; month: number; day: number }) =>
  `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;

const plainDate = (iso: string) => `${Number(iso.slice(0, 4))}년 ${Number(iso.slice(5, 7))}월 ${Number(iso.slice(8, 10))}일`;

export function DateField({
  id,
  value,
  onChange,
  popoverContainer,
  name = '날짜',
  min,
  max,
  clearable = false,
  plain = false,
  placeholder = '날짜 고르기',
  describedBy,
}: {
  id: string;
  /** "YYYY-MM-DD". clearable이면 ''(비어 있음)도 된다. */
  value: string;
  onChange: (date: string) => void;
  popoverContainer?: RefObject<HTMLDivElement | null>;
  /** 화면 읽기용 이름 앞부분(예: "생년월일"). */
  name?: string;
  /** 고를 수 있는 첫날·마지막 날(포함). 생년월일은 max=오늘, 휴무 끝나는 날은 min=시작일. */
  min?: string;
  max?: string;
  /** 비울 수 있는 칸(생년월일·끝나는 날) — 달력 아래 "지우기". */
  clearable?: boolean;
  /** 요일 없는 "1990년 3월 5일" 한 줄(생년월일·휴무). 예약은 "2026년 / 11/24(화)". */
  plain?: boolean;
  placeholder?: string;
  describedBy?: string;
}) {
  const [open, setOpen] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // 폰에서는 팝업 높이가 모자라 달 아래쪽이 가려진다 — 고른 날(없으면 오늘)이 보이게 팝업 안만 민다(12/21 사용자 QA UX-02).
  // 칸이 이미 보이면(데스크톱) 움직이지 않는다. 위치 계산 뒤에 재도록 한 프레임 기다린다.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const box = contentRef.current;
      const day = box?.querySelector('[data-selected]') ?? box?.querySelector('[data-today]');
      if (!box || !day) return;
      const below = day.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
      if (below > 0) box.scrollTop += below + 12;
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const empty = value === '';
  // 빈 칸이면 달력은 마지막으로 고를 수 있는 날(없으면 오늘)의 달에서 연다.
  const selectedDate = empty ? undefined : toPicker(value);
  const viewDate = selectedDate ?? (max ? toPicker(max) : undefined);
  const constraints: DatePickerConstraint[] = [];
  if (min) constraints.push(dateOnOrAfter(toPicker(min)));
  if (max) constraints.push(dateOnOrBefore(toPicker(max)));
  // 생년월일처럼 멀리 가야 하는 칸은 제목(연·월) 휠로 넘긴다. 범위는 min·max에 맞춘다(기본은 SEED: 올해 ±100).
  const yearRange = min || max
    ? {
      start: min ? Number(min.slice(0, 4)) : Number((max as string).slice(0, 4)) - 100,
      end: max ? Number(max.slice(0, 4)) : Number((min as string).slice(0, 4)) + 100,
    }
    : undefined;
  const dateLabel = empty ? placeholder : plain ? plainDate(value) : `${toPicker(value).year}년 ${shortDate(value)}`;
  return (
    // 아래로 열되 자리가 모자라면 위로 뒤집는다. 예약 시트도 같다(12/22 옵마 결정, 11/22 "아래로만"을 바꿈 — 리허설 F2).
    <Popover.Root open={open} onOpenChange={setOpen} placement="bottom-start" flip>
      <Popover.Trigger asChild>
        <button id={id} type="button" className={fieldButton} aria-label={empty ? `${name} · 달력 열기` : `${name} ${dateLabel} · 달력 열기`} aria-describedby={describedBy}>
          {empty ? (
            <span className="text-ink-soft">{placeholder}</span>
          ) : plain ? (
            <span>{plainDate(value)}</span>
          ) : (
            <span className="grid min-w-0 leading-tight">
              <span className="text-sm text-ink-soft">{toPicker(value).year}년</span>
              <span>{shortDate(value)}</span>
            </span>
          )}
          <CalendarDays aria-hidden size={20} className="shrink-0 text-ink-soft" />
        </button>
      </Popover.Trigger>
      {open && (
        <Popover.Positioner container={popoverContainer}>
          {/* 열리는 동안에도 아래 폼 글자가 비치지 않게: 표면색 바탕을 못 박고 SEED 기본 열림 페이드(투명→불투명)는 끈다 — 커지는 움직임만 남긴다(QA 12/20). */}
          <Popover.Content ref={contentRef} className="max-h-[var(--seed-popover-available-height)] w-[320px] max-w-[calc(100vw-32px)] overflow-y-auto overscroll-contain bg-surface p-3 [--seed-enter-opacity:1]">
            <DatePicker.Root
              value={selectedDate}
              defaultViewDate={viewDate}
              constraints={constraints}
              yearRange={yearRange}
              onValueChange={(d) => {
                onChange(fromPicker(d));
                setOpen(false);
              }}
              locale="ko-KR"
              weekStartsOn={1}
              visibleRange="month"
              // 첫 자식 = 머리글(달 이름·이전/다음 달). 폰에서 팝업 안을 밀어 28~31일을 볼 때도 가려지지 않게 위에 붙인다(12/21 사용자 QA).
              className="shrink-0 [&>[data-wheel-open]]:hidden [&>[class*='wheelContainer']]:static [&>:first-child]:sticky [&>:first-child]:-top-3 [&>:first-child]:z-10 [&>:first-child]:bg-surface"
            >
              {/* 폰에서 팝업 안을 밀어 28~31일을 볼 때도 달 이름·이전/다음 달 버튼이 가려지지 않게 머리글을 위에 붙인다(12/21 사용자 QA). */}
              <DatePicker.Header ref={headerRef} leftIcon={<ChevronLeft />} rightIcon={<ChevronRight />} headerIcon={<ChevronDown />} />
              <DatePicker.Calendar leftIcon={<ChevronLeft />} rightIcon={<ChevronRight />} />
              <DatePicker.Wheel>
                {({ rootProps, columns }) => (
                  <div className="grid w-full gap-2">
                    <WheelPicker.Root {...rootProps} itemSize={40} visibleItemCount={5} scrollFogSize={56}>
                      {columns.map(({ id, ...column }) => <WheelPicker.Column key={id} {...column} />)}
                    </WheelPicker.Root>
                    <ActionButton
                      variant="brandSolid"
                      size="medium"
                      onClick={() => {
                        // SEED는 제목 버튼을 닫을 때 휠의 연·월을 달력에 반영한다.
                        const heading = headerRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]');
                        heading?.click();
                        heading?.focus();
                      }}
                    >
                      완료
                    </ActionButton>
                  </div>
                )}
              </DatePicker.Wheel>
            </DatePicker.Root>
            {clearable && !empty && (
              <ActionButton type="button" variant="ghost" size="small" className="mt-1 w-full" onClick={() => { onChange(''); setOpen(false); }}>
                지우기
              </ActionButton>
            )}
          </Popover.Content>
        </Popover.Positioner>
      )}
    </Popover.Root>
  );
}

export function TimeField({
  id,
  value,
  options,
  onChange,
  phone,
  inside,
  name = '시작',
  placeholder = '시각 고르기',
  className,
}: {
  id: string;
  value: string;
  options: readonly string[];
  onChange: (time: string) => void;
  phone: boolean;
  /** 주면 이 밖의 시각에 '영업시간 밖'을 붙이고, 빈 값에서 휠을 열 때 첫 영업 시각을 고른다(QA#20). */
  inside?: ReadonlySet<string>;
  /** 화면 읽기용 이름(예: "월요일 여는 시각"). */
  name?: string;
  placeholder?: string;
  /** 칸 크기 바꾸기(영업시간처럼 한 줄에 두 칸일 때 작게). */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // 빈 칸 누르기로 들어온 시각이 목록에 없으면(영업시간 밖 등) 그대로 보이도록 끼워 넣는다 — 저장 때 거부 문구가 나온다.
  const list = value === '' || options.includes(value) ? options : [...options, value].sort();
  // 빈 값 = `+ 예약`으로 열어 아직 시각을 안 고름(설계 06 D1). 자리 글자를 보이고, 목록에서 골라야 채워진다.
  const shown = value || placeholder;
  const label = (t: string) => (inside && !inside.has(t) ? `${t} · 영업시간 밖` : t);
  if (phone) {
    return (
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // 휠은 늘 한 칸을 가리키므로, 빈 값에서 열면 처음 보이는 시각을 고른 것으로 한다.
          const first = list.find((t) => !inside || inside.has(t)) ?? list[0];
          if (next && !value && first) onChange(first);
        }}
        placement="bottom-end"
      >
        <Popover.Trigger asChild>
          <button id={id} type="button" className={cn(fieldButton, className)} aria-label={value ? `${name} ${value} · 시각 고르기` : `${name} · 시각 고르기`}>
            <span className={cn(!value && 'text-ink-soft')}>{shown}</span>
            <Clock aria-hidden size={20} className="shrink-0 text-ink-soft" />
          </button>
        </Popover.Trigger>
        <Popover.Positioner>
          <Popover.Content className="w-[180px] p-2">
            <WheelPicker.Root aria-label={name === '시작' ? '시작 시각' : name}>
              <WheelPicker.Column options={list.map((t) => ({ value: t, label: label(t) }))} value={value} onValueChange={(v) => onChange(v)} />
            </WheelPicker.Root>
          </Popover.Content>
        </Popover.Positioner>
      </Popover.Root>
    );
  }
  return (
    <Select.Root value={value ? [value] : []} onValueChange={(v) => v[0] && onChange(v[0])}>
      <Select.Trigger id={id} aria-label={value ? `${name} ${value}` : `${name} · 시각 고르기`} className={cn(fieldButton, 'justify-between', className)}>
        {value ? <Select.Value>{value}</Select.Value> : <Select.Placeholder className="text-ink-soft">{shown}</Select.Placeholder>}
        <ChevronDown aria-hidden size={20} className="shrink-0 text-ink-soft" />
      </Select.Trigger>
      <Select.Positioner>
        <Select.Content className="max-h-[280px] overflow-y-auto">
          {list.map((t) => (
            <Select.Item key={t} value={t}>
              <Select.ItemLabel>{label(t)}</Select.ItemLabel>
              <Select.ItemIndicator selected={<Check />} />
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Positioner>
    </Select.Root>
  );
}

/** 예약 시각의 목록 보기와 실제 폼 값은 각각 관리한다. */
export function AppointmentTimeField({
  id,
  value,
  options,
  inside,
  onChange,
  phone,
  popoverContainer,
}: {
  id: string;
  value: string;
  options: readonly string[];
  inside: ReadonlySet<string>;
  onChange: (time: string) => void;
  phone: boolean;
  popoverContainer?: RefObject<HTMLDivElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [showOutside, setShowOutside] = useState(false);
  const [focusedTime, setFocusedTime] = useState<string | null>(null);
  const regular = options.filter((time) => inside.has(time));
  const outside = options.filter((time) => !inside.has(time));
  const list = showOutside ? outside : regular;
  const focusTime = (focusedTime && list.includes(focusedTime) ? focusedTime : null)
    ?? (list.includes(value) ? value : list[0]);
  const Icon = phone ? Clock : ChevronDown;

  const switchList = (outsideHours: boolean) => {
    setShowOutside(outsideHours);
    setFocusedTime(null);
  };
  // 열 때 고른 시각(없으면 목록 처음 = 영업 시작) 근처로 스크롤한다 — 00시부터 다시 찾지 않게(사용자 QA U03).
  // 목록이 화면에 붙고 팝오버 높이가 정해진 다음 프레임에 맞춘다.
  // 목록이 새로 붙을 때만(열기·범위 바꾸기) 부른다 — 고정 함수라 다시 그릴 때마다 스크롤을 되돌리지 않는다.
  const scrollToCurrent = useCallback((box: HTMLDivElement | null) => {
    if (!box) return;
    requestAnimationFrame(() => {
      const target = box.querySelector<HTMLElement>('[tabindex="0"]');
      if (target) box.scrollTop = target.offsetTop - (box.clientHeight - target.offsetHeight) / 2;
    });
  }, []);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) switchList(regular.length === 0 && outside.length > 0);
        setOpen(next);
      }}
      placement="bottom-end"
    >
      <Popover.Trigger asChild>
        <button id={id} type="button" className={fieldButton} aria-label={value ? `시작 ${value} · 시각 고르기` : '시작 · 시각 고르기'}>
          <span className={cn(!value && 'text-ink-soft')}>{value || '시각 고르기'}</span>
          <Icon aria-hidden size={20} className="shrink-0 text-ink-soft" />
        </button>
      </Popover.Trigger>
      {open && (
        <Popover.Positioner container={popoverContainer}>
          <Popover.Content
            aria-label="시작 시각 고르기"
            className="flex max-h-[min(320px,var(--seed-popover-available-height))] w-[236px] max-w-[calc(100vw-32px)] flex-col gap-2 overflow-hidden p-2"
          >
            {outside.length > 0 && (
              <div role="group" aria-label="시각 범위" className="grid shrink-0 grid-cols-2 gap-1 rounded-lg bg-cal-closed p-1">
                {([false, true] as const).map((outsideHours) => (
                  <button
                    key={String(outsideHours)}
                    type="button"
                    aria-pressed={showOutside === outsideHours}
                    className="min-h-10 rounded-md px-1 text-sm font-semibold whitespace-nowrap text-ink-soft aria-pressed:bg-surface aria-pressed:text-ink aria-pressed:shadow-sm"
                    onClick={() => switchList(outsideHours)}
                  >
                    {outsideHours ? '영업시간 외' : '영업시간'}
                  </button>
                ))}
              </div>
            )}
            {list.length === 0 ? (
              <p role="status" className="px-2 py-2 text-sm text-ink-soft">영업시간에 선택할 수 있는 시각이 없어요.</p>
            ) : (
              <div
                key={showOutside ? 'outside' : 'regular'}
                ref={scrollToCurrent}
                role="listbox"
                aria-label={showOutside ? '영업시간 외 시작 시각' : '시작 시각'}
                className="relative min-h-0 overflow-y-auto overscroll-contain touch-pan-y"
                onKeyDown={(event) => {
                  const index = Array.from(event.currentTarget.children).indexOf(event.target as HTMLElement);
                  const next = {
                    ArrowDown: Math.min(index + 1, list.length - 1),
                    ArrowUp: Math.max(index - 1, 0),
                    Home: 0,
                    End: list.length - 1,
                  }[event.key];
                  if (next === undefined) return;
                  event.preventDefault();
                  (event.currentTarget.children[next] as HTMLElement | undefined)?.focus();
                }}
              >
                {list.map((time) => (
                  <button
                    key={time}
                    type="button"
                    role="option"
                    aria-selected={time === value}
                    tabIndex={time === focusTime ? 0 : -1}
                    className="flex min-h-11 w-full items-center justify-between rounded-lg px-3 text-left tabular-nums hover:bg-cal-closed focus-visible:bg-cal-closed aria-selected:bg-cal-appt aria-selected:text-cal-appt-text"
                    onFocus={() => setFocusedTime(time)}
                    onClick={() => {
                      onChange(time);
                      setOpen(false);
                    }}
                  >
                    {time}
                    {time === value && <Check aria-hidden size={16} />}
                  </button>
                ))}
              </div>
            )}
          </Popover.Content>
        </Popover.Positioner>
      )}
    </Popover.Root>
  );
}
