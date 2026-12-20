// 폰 주 보기 위의 7일 띠(화면 설계서 W1 "폰 · 주", 디자인 HTML .wkstrip): 요일·날짜·예약 점. 날을 누르면 아래 하루 시간표와 주소 ?date=가 바뀐다.
// 좌우로 밀면 이전·다음 주(11/21 옵마 결정). 밀 수 없는 마우스·키보드·스크린리더용으로 양옆에 작은 ‹ ›(이전 주·다음 주)도 둔다
// — 카본 QA-16②, 데스크톱 주 보기의 같은 이름 버튼과 같은 onStep.
import { ActionButton, Icon } from '@seed-design/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { isClosedDay, isShown, shopDate, type CalendarData } from '@/features/calendar/model';
import { useSwipe } from '@/lib/useSwipe';
import { cn } from '@/lib/utils';

const WEEKDAY = ['월', '화', '수', '목', '금', '토', '일'];

interface Props {
  days: string[];
  data: CalendarData;
  selected: string;
  today: string;
  appointmentsReady?: boolean;
  onPick: (date: string) => void;
  onStep: (n: 1 | -1) => void;
}

export function WeekStrip({ days, data, selected, today, appointmentsReady = true, onPick, onStep }: Props) {
  const swipe = useSwipe(onStep);
  const count = (d: string) => data.appointments.filter((a) => isShown(a) && shopDate(Date.parse(a.startAt)) === d).length;
  const stepButton = (n: 1 | -1) => (
    <ActionButton type="button" variant="ghost" size="small" layout="iconOnly" className="min-h-11 min-w-8 shrink-0"
      aria-label={n < 0 ? '이전 주' : '다음 주'} onClick={() => onStep(n)}>
      <Icon svg={n < 0 ? <ChevronLeft /> : <ChevronRight />} />
    </ActionButton>
  );
  return (
    <div className="flex items-center px-1 pt-1 pb-2" {...swipe}>
    {stepButton(-1)}
    <div role="group" aria-label="날짜 고르기" className="grid min-w-0 flex-1 grid-cols-7 gap-0.5">
      {days.map((d, i) => {
        const n = count(d);
        const on = d === selected;
        const closed = isClosedDay(d, data.closures);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={on}
            aria-current={d === today ? 'date' : undefined}
            aria-label={`${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일 ${WEEKDAY[i]}요일 · ${closed ? '휴무' : !appointmentsReady ? '예약 정보 미확인' : `예약 ${String(n).padStart(2, '0')}건`}`}
            onClick={() => onPick(d)}
            className={cn(
              'grid justify-items-center gap-0.5 rounded-[14px] pt-1.5 pb-[7px] text-sm',
              on ? 'bg-brand text-on-brand' : 'text-ink-soft',
            )}
          >
            <span>{WEEKDAY[i]}</span>
            <b className={cn('text-[17px] font-bold tabular-nums', on ? 'text-on-brand' : closed ? 'text-ink-subtle' : 'text-ink')}>
              {Number(d.slice(8, 10))}
            </b>
            {/* 예약이 있는 날만 점 — 몇 건인지는 aria-label로 */}
            <i
              aria-hidden
              className={cn('size-[5px] rounded-full', n > 0 && !closed ? (on ? 'bg-on-brand' : 'bg-brand-text') : 'bg-transparent')}
            />
          </button>
        );
      })}
    </div>
    {stepButton(1)}
    </div>
  );
}
