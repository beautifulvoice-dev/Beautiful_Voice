// 홈 예약 카드(F01) — 목록 행과 상세. 원장은 빈 칸만 채워 수락한다(카본 12/06 결정 7, 설계 20 §2-1·§4-1).
// 수락 요청·결과 처리는 홈(CompletionHomePreview)이 맡는다 — 결과를 모를 때 최초 요청을 그대로 다시 보내려고(D14).
import { ActionButton, Badge, Chip, Field, RadioGroupItemHiddenInput, TextField } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { DateField, TimeField } from '@/components/DateTimeFields';
import { channelText, customerText, type BookingAcceptRequest, type BookingCard, type HomeCard } from '@/features/cards/api';
import { shopIso, warningText } from '@/features/calendar/bookingText';
import { appointmentStartTimes, shopDate, shopTime } from '@/features/calendar/model';
import { formatPhone } from '@/features/customers/model';
import { useIsPhone } from '@/lib/useLayout';


const DATE_WARNINGS: ReadonlySet<string> = new Set(['OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY']);
export const when = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
const whenText = (iso: string) => when.format(new Date(iso));

/** 홈 목록의 예약·문의 카드 한 줄. */
export function HomeCardRow({ card }: { card: HomeCard }) {
  const status = card.kind === 'inquiry' ? '답장 템플릿 고르기'
    : card.timeCheck ? '날짜를 확인해 주세요'
    : card.warnings.length ? '겹치는 일정이 있어요'
    : !card.menu ? '메뉴 비어 있음' : card.menu.name;
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 text-sm">
        <Badge.Root tone={card.kind === 'inquiry' ? 'neutral' : 'brand'} variant="weak" size="medium">
          <Badge.Label>{card.kind === 'inquiry' ? '문의' : '예약'}</Badge.Label>
        </Badge.Root>
        <strong className="text-base">{customerText(card.customer)}</strong>
        {card.kind === 'booking_registration' && card.startAt && (
          <time dateTime={card.startAt} className="tabular-nums text-ink-soft">{whenText(card.startAt)}</time>
        )}
        {card.kind === 'booking_registration' && card.timeCheck && (
          <Badge.Root tone="warning" variant="weak" size="medium"><Badge.Label>시간 확인</Badge.Label></Badge.Root>
        )}
      </span>
      <span className="mt-1 block text-sm text-ink-soft">{channelText[card.channel]} · {card.kind === 'inquiry' ? card.summary : status}</span>
    </>
  );
}

export interface PendingAccept {
  cardId: string;
  body: BookingAcceptRequest;
  key: string;
  label: string;
  sending?: boolean;
}

const NO_CALENDAR = { data: { appointments: [], blocks: [], businessHours: null }, startAt: '' };
const CUSTOM = 'custom';

export function BookingInspector({ card, pending, onAccept, onRetry }: {
  card: BookingCard;
  /** 결과를 아직 모르는 앞선 수락. 있으면 입력을 잠그고 [다시 확인]만 보인다. */
  pending?: PendingAccept;
  onAccept: (body: BookingAcceptRequest) => void;
  onRetry: () => void;
}) {
  const phoneLayout = useIsPhone();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  // undefined = 손대지 않음. 값이 있는 칸은 [고치기]를 눌러야 입력 칸이 열린다(설계 20 D2).
  const [name, setName] = useState<string>();
  const [phone, setPhone] = useState<string>();
  const [editTime, setEditTime] = useState(false);
  const candidates = [...new Set([card.timeCheck?.ruleStartAt, card.timeCheck?.modelStartAt].filter((x): x is string => !!x))];
  const [pick, setPick] = useState<string>();
  const initial = card.startAt ?? candidates[0];
  const [date, setDate] = useState(initial ? shopDate(Date.parse(initial)) : '');
  const [time, setTime] = useState(initial ? shopTime(initial) : '');

  const typed = date && time ? shopIso(date, time) : null;
  // 시간 확인 카드는 원장이 고른 값만 쓴다(빠른 수락 금지).
  const startAt = card.timeCheck ? (pick === CUSTOM ? typed : pick ?? null) : editTime || !card.startAt ? typed : card.startAt;
  const nameIn = name?.trim();
  const phoneIn = phone?.replace(/\D/g, '');
  const finalName = nameIn || card.customer.name;
  const finalPhone = phoneIn || card.customer.phone;
  const changes: BookingAcceptRequest['changes'] = {};
  if (nameIn && nameIn !== card.customer.name) changes.customerName = nameIn;
  if (phoneIn && phoneIn !== card.customer.phone) changes.customerPhone = phoneIn;
  if (startAt && (card.timeCheck || startAt !== card.startAt)) changes.startAt = startAt;
  // 날짜에 기대는 경고(영업시간 밖·휴무일)는 고른 시각이 있어야 문구를 만들 수 있다(없으면 Invalid time value).
  const validAt = startAt && !Number.isNaN(Date.parse(startAt)) ? startAt : null;
  const canAccept = !!startAt && !!(finalName || finalPhone) && !pending;
  const relinks = !!card.customer.id && !!(changes.customerName || changes.customerPhone);
  const { all, inside } = appointmentStartTimes(date || shopDate(Date.now()), null);

  const timeFields = (
    <div className="grid gap-2 sm:grid-cols-2">
      <DateField id={`card-date-${card.id}`} value={date} onChange={setDate} />
      <TimeField id={`card-time-${card.id}`} value={time} options={all} inside={inside} onChange={setTime} phone={phoneLayout} />
    </div>
  );

  return (
    <aside ref={panel} tabIndex={-1} aria-label="예약 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm text-ink-soft">{channelText[card.channel]} · {whenText(card.receivedAt)} 받음</p>
        <p className="text-sm">{card.summary}</p>
        <fieldset disabled={!!pending} className="space-y-4">
          <Slot label="이름" value={card.customer.name} input={name} onInput={setName} required={!finalPhone} />
          <Slot label="전화번호" value={card.customer.phone && formatPhone(card.customer.phone)} input={phone} onInput={setPhone} required={!finalName} type="tel" />
          {!finalPhone && <p className="text-sm text-ink-soft">번호가 없어 문자를 못 보내요.</p>}
          {relinks && <p className="text-sm text-ink-soft">수락할 때 고친 이름·번호로 손님을 다시 찾아요.</p>}
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">날짜·시각</h3>
            {card.timeCheck ? (
              <>
                <Badge.Root tone="warning" variant="weak" size="large"><Badge.Label className="text-sm">시간 확인 · 날짜를 골라 주세요</Badge.Label></Badge.Root>
                <Chip.RadioRoot aria-label="날짜·시각 고르기" value={pick ?? ''} onValueChange={setPick} className="flex flex-wrap gap-2">
                  {candidates.map((iso) => (
                    <Chip.RadioItem key={iso} value={iso} variant="solid" size="medium">
                      <RadioGroupItemHiddenInput /><Chip.Label>{whenText(iso)}</Chip.Label>
                    </Chip.RadioItem>
                  ))}
                  <Chip.RadioItem value={CUSTOM} variant="solid" size="medium"><RadioGroupItemHiddenInput /><Chip.Label>직접 고르기</Chip.Label></Chip.RadioItem>
                </Chip.RadioRoot>
                {pick === CUSTOM && timeFields}
              </>
            ) : card.startAt && !editTime ? (
              <p className="flex items-center justify-between gap-2 text-sm">
                <span className="tabular-nums">{whenText(card.startAt)}</span>
                <ActionButton type="button" variant="ghost" size="small" onClick={() => setEditTime(true)}>날짜·시각 고치기</ActionButton>
              </p>
            ) : (
              <>{timeFields}{!card.startAt && <p className="text-sm text-ink-soft">채워야 수락돼요.</p>}</>
            )}
          </section>
          <p className="text-sm">
            <span className="font-semibold">메뉴</span>{' '}
            {card.menu ? card.menu.name : <span className="text-ink-soft">비어 있음 · 비워도 수락돼요. 나중에 캘린더에서 채울 수 있어요.</span>}
          </p>
          {card.warnings.filter(({ code }) => validAt || !DATE_WARNINGS.has(code)).map((warning) => (
            <p key={warning.code} className="text-sm text-critical-text">{warningText(warning, { ...NO_CALENDAR, startAt: validAt ?? '' })}</p>
          ))}
        </fieldset>
        {pending ? (
          <div className="space-y-2">
            <p role="status" className="text-sm">앞서 보낸 수락의 결과를 확인하지 못했어요. 같은 내용으로 다시 확인해요.</p>
            <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" loading={pending.sending} onClick={onRetry}>다시 확인</ActionButton>
          </div>
        ) : (
          <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" disabled={!canAccept}
            onClick={() => canAccept && onAccept({ cardVersion: card.cardVersion, changes })}>수락</ActionButton>
        )}
      </div>
    </aside>
  );
}

/** 카드 칸 하나: 빈 칸이면 바로 입력, 값이 있으면 글 + [고치기]. */
function Slot({ label, value, input, onInput, required, type }: {
  label: string; value: string | null; input: string | undefined; onInput: (value: string) => void; required: boolean; type?: string;
}) {
  if (value && input === undefined) {
    return (
      <p className="flex items-center justify-between gap-2 text-sm">
        <span><span className="font-semibold">{label}</span> {value}</span>
        <ActionButton type="button" variant="ghost" size="small" onClick={() => onInput(value)}>{label} 고치기</ActionButton>
      </p>
    );
  }
  return (
    <Field.Root>
      <Field.Header><Field.Label>{label}</Field.Label></Field.Header>
      <TextField.Root size="large"><TextField.Input type={type} value={input ?? ''} onChange={(event) => onInput(event.target.value)} /></TextField.Root>
      {!value && <Field.Footer><Field.Description>{required ? '이름이나 번호 중 하나는 채워야 수락돼요.' : '비워도 돼요.'}</Field.Description></Field.Footer>}
    </Field.Root>
  );
}
