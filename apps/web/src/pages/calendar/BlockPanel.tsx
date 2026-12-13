// 관리 불가 시간 보기·바꾸기·지우기(화면 설계서 W4 "저장, 지우기 — 지우기는 확인 시트", BEA-179). 캘린더의 회색 빗금 칸을 누르면 연다.
// 지우면 그 시간에 다시 예약할 수 있고, 겹침 표시가 사라진다(설계 09). 바꾸기는 날짜·시작·끝·메모(#42 PATCH, 설계 09 D2).
import { ActionButton, AlertDialog, Callout, Field, Icon, ResponsiveSidePanel, TextField } from '@seed-design/react';
import { X } from 'lucide-react';
import { useRef, useState } from 'react';
import { DateField, TimeField } from '@/components/DateTimeFields';
import { rejectText, shopIso, shortDate } from '@/features/calendar/bookingText';
import { useCalendarApi, type BlockChange } from '@/features/calendar/api';
import { appointmentStartTimes, shopDate, shopTime, type CalendarBlock, type CalendarData } from '@/features/calendar/model';
import { useRetryKey } from '@/lib/retryKey';
import { useIsPhone } from '@/lib/useLayout';
import { cn } from '@/lib/utils';
import { CalendarConfirmTitle, CalendarSheet, calendarIconButtonClass, sheetBodyClass, sheetFootClass, sheetHeadClass, titleClass } from './Sheet';

interface Props {
  block: CalendarBlock | null;
  data: Pick<CalendarData, 'appointments' | 'staff' | 'businessHours'> | null;
  onClose: () => void;
  /**
   * 지웠다 — 캘린더를 다시 불러온다. 그사이 바뀌었거나 이미 지워졌을 때도 다시 불러온다.
   * reloadOnly면 패널은 둔 채 다시 불러오기만(바꾸기 저장 뒤에도 이걸로 새 version을 받는다).
   */
  onRemoved: (reloadOnly?: boolean) => void;
}

/** "11/24(화) 14:00–16:00", 날을 넘으면 "11/24(화) 22:00–11/25(수) 01:00". */
export function blockPeriodText(b: Pick<CalendarBlock, 'startAt' | 'endAt'>): string {
  const [d1, d2] = [shopDate(Date.parse(b.startAt)), shopDate(Date.parse(b.endAt) - 1)];
  return d1 === d2
    ? `${shortDate(d1)} ${shopTime(b.startAt)}–${shopTime(b.endAt)}`
    : `${shortDate(d1)} ${shopTime(b.startAt)}–${shortDate(shopDate(Date.parse(b.endAt)))} ${shopTime(b.endAt)}`;
}

export function BlockPanel({ block, data, onClose, onRemoved }: Props) {
  return (
    <CalendarSheet open={block !== null} onClose={onClose}>
      {block && <Body key={block.id} b={block} data={data} onClose={onClose} onRemoved={onRemoved} />}
    </CalendarSheet>
  );
}

function Body({ b, data, onClose, onRemoved }: { b: CalendarBlock; data: Props['data']; onClose: () => void; onRemoved: Props['onRemoved'] }) {
  const api = useCalendarApi();
  const phone = useIsPhone();
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRetryKey();
  const who = b.allStaff
    ? '모든 담당자'
    : b.staffIds.map((id) => data?.staff.find((s) => s.id === id)?.name ?? '숨긴 담당자').join(', ');
  // 이 차단과 겹친 예약(서버 blockedBy, 없으면 화면 판정은 캘린더 칸이 이미 보여 준다).
  const overlapped = (data?.appointments ?? []).filter((a) => a.blockedBy?.includes(b.id)).length;

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await api.removeBlock(b.id, b.version, { idempotencyKey: key.keyFor(`${b.id}|${b.version}`) });
    setBusy(false);
    setConfirm(false);
    if (r.ok) {
      key.settle();
      return onRemoved();
    }
    if (r.reason !== 'NETWORK') key.settle();
    if (r.reason === 'NOT_FOUND') {
      // 다른 곳에서 먼저 지웠다 — 원하는 상태라 닫고 다시 불러온다.
      return onRemoved(true);
    }
    if (r.reason === 'VERSION_CONFLICT') onRemoved(true);
    setError(
      r.reason === 'VERSION_CONFLICT'
        ? '그사이 다른 곳에서 이 관리 불가 시간이 바뀌었어요. 다시 불러왔으니 확인해 주세요.'
        : rejectText(r.reason),
    );
  };

  const header = (
    <ResponsiveSidePanel.Header className={sheetHeadClass(phone)}>
      <div className="flex items-center justify-between gap-2">
        <ResponsiveSidePanel.Title className={cn(titleClass, 'text-xl font-bold tracking-[-0.02em]')}>관리 불가 시간</ResponsiveSidePanel.Title>
        <ActionButton variant="ghost" size="small" layout="iconOnly" className={calendarIconButtonClass} aria-label="닫기" disabled={busy} onClick={onClose}>
          <Icon svg={<X />} />
        </ActionButton>
      </div>
    </ResponsiveSidePanel.Header>
  );

  if (editing) {
    return (
      <>
        {header}
        <EditForm
          b={b}
          businessHours={data?.businessHours ?? null}
          busy={busy}
          setBusy={setBusy}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onRemoved(true);
          }}
          onGone={() => onRemoved(true)}
        />
      </>
    );
  }

  return (
    <>
      {header}
      <ResponsiveSidePanel.Body className={sheetBodyClass(phone)}>
        <b className="text-lg tabular-nums">{blockPeriodText(b)}</b>
        <dl className="m-0 grid grid-cols-[76px_minmax(0,1fr)] gap-x-2.5 gap-y-2 text-[15px]">
          <dt className="text-ink-soft">누구</dt>
          <dd className="m-0">{who}</dd>
          <dt className="text-ink-soft">메모</dt>
          <dd className="m-0">{b.memo ?? '메모 없음'}</dd>
        </dl>
        {overlapped > 0 && (
          <Callout.Root tone="critical">
            <Callout.Content>
              <Callout.Description>이 시간과 겹친 예약이 {overlapped}건 있어요. 예약은 그대로 있어요.</Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
        {error && (
          <Callout.Root tone="critical" role="alert">
            <Callout.Content>
              <Callout.Title>지우지 못했어요</Callout.Title>
              <Callout.Description>{error}</Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
      </ResponsiveSidePanel.Body>
      <ResponsiveSidePanel.Footer className={cn(sheetFootClass(phone), 'gap-[5px]')}>
        <ActionButton variant="neutralWeak" size={phone ? 'large' : 'medium'} flexGrow={1} loading={busy} onClick={() => setConfirm(true)}>
          지우기
        </ActionButton>
        <ActionButton
          variant="neutralSolid"
          size={phone ? 'large' : 'medium'}
          flexGrow={1}
          disabled={busy}
          onClick={() => {
            setError(null);
            setEditing(true);
          }}
        >
          바꾸기
        </ActionButton>
      </ResponsiveSidePanel.Footer>
      {/* 지우기는 확인 시트(설계서 W4). 확인 창은 시트 안에 둔다 — 폰 아래 시트 뒤로 가려지지 않게. */}
      <AlertDialog.Root open={confirm} onOpenChange={(o) => !busy && setConfirm(o)}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <CalendarConfirmTitle disabled={busy}>{blockPeriodText(b)} 관리 불가 시간을 지울까요?</CalendarConfirmTitle>
              <AlertDialog.Description>지우면 이 시간에 다시 예약을 넣을 수 있어요.</AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild>
                <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={busy}>
                  그만두기
                </ActionButton>
              </AlertDialog.Action>
              <ActionButton variant="criticalSolid" size="large" flexGrow={1} loading={busy} onClick={remove}>
                지우기
              </ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>
    </>
  );
}

// ── 바꾸기(#42 PATCH) ─────────────────────────────────────────

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const fromMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/**
 * 고치기 칸의 처음 값. 하루 안의 차단만 날짜·시작·끝을 고친다 — 매장 자정에 끝나면 끝을 24:00으로 본다.
 * ASSUMPTION: 여러 날에 걸친 차단(AI·앱에서 생길 수 있음)은 이 화면에서 메모만 고친다(넣기 화면도 하루 안만 만든다).
 */
export function blockEditStart(b: Pick<CalendarBlock, 'startAt' | 'endAt'>): { date: string; from: string; to: string; oneDay: boolean } {
  const date = shopDate(Date.parse(b.startAt));
  const oneDay = date === shopDate(Date.parse(b.endAt) - 1);
  const to = shopTime(b.endAt);
  return { date, from: shopTime(b.startAt), to: oneDay && to === '00:00' ? '24:00' : to, oneDay };
}

/** 끝 목록: 시작보다 늦은 15분 단위 + 24:00(그날 끝까지). */
export function blockEndChoices(from: string): string[] {
  const out: string[] = [];
  for (let m = (Math.floor(toMin(from) / 15) + 1) * 15; m <= 24 * 60; m += 15) out.push(fromMin(m));
  return out;
}

/**
 * 고친 칸 → 보낼 시작·끝. 날짜·시각을 그대로 두면 원래 값을 쓴다 — 분까지만 보이는 칸으로 다시 만들면
 * 초가 있는 차단(AI·앱)에서 메모만 고쳐도 시각이 바뀐다(#270 리뷰). 여러 날 차단은 늘 원래 값.
 */
export function blockDraftPeriod(
  b: Pick<CalendarBlock, 'startAt' | 'endAt'>,
  date: string,
  times: { from: string; to: string },
): { startAt: string; endAt: string } {
  const first = blockEditStart(b);
  if (!first.oneDay) return { startAt: b.startAt, endAt: b.endAt };
  const sameDate = date === first.date;
  return {
    startAt: sameDate && times.from === first.from ? b.startAt : shopIso(date, times.from),
    endAt: sameDate && times.to === first.to ? b.endAt : shopIso(date, times.to),
  };
}

/** 바뀐 칸만 담는다. 아무것도 안 바뀌었으면 null(요청하지 않는다). */
export function blockChangeOf(
  b: Pick<CalendarBlock, 'startAt' | 'endAt' | 'memo' | 'version'>,
  draft: { startAt: string; endAt: string; memo: string },
): BlockChange | null {
  const change: BlockChange = { version: b.version };
  if (Date.parse(draft.startAt) !== Date.parse(b.startAt)) change.startAt = draft.startAt;
  if (Date.parse(draft.endAt) !== Date.parse(b.endAt)) change.endAt = draft.endAt;
  const memo = draft.memo.trim() || null;
  if (memo !== (b.memo ?? null)) change.memo = memo;
  return Object.keys(change).length > 1 ? change : null;
}

/**
 * 날짜·시작·끝·메모 고치기. 시작 목록은 하루 전체 15분(영업시간 밖 표시) — 차단은 영업시간과 상관없이 막을 수 있다.
 * 기존 예약과 겹쳐도 저장되고(R50), 저장 뒤 보기 화면의 겹침 안내가 서버 blockedBy로 다시 보인다.
 * ASSUMPTION: 대상(모든 담당자·누구)은 바꾸지 않는다 — 바꾸려면 지우고 다시 넣는다.
 */
function EditForm({
  b,
  businessHours,
  busy,
  setBusy,
  onCancel,
  onSaved,
  onGone,
}: {
  b: CalendarBlock;
  businessHours: CalendarData['businessHours'];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCancel: () => void;
  onSaved: () => void;
  /** 그사이 바뀌었거나 지워졌다 — 다시 불러온다(지워졌으면 패널이 닫힌다). */
  onGone: () => void;
}) {
  const api = useCalendarApi();
  const phone = useIsPhone();
  const datePopoverContainer = useRef<HTMLDivElement>(null);
  const first = blockEditStart(b);
  const [date, setDate] = useState(first.date);
  const [times, setTimes] = useState({ from: first.from, to: first.to });
  const [memo, setMemo] = useState(b.memo ?? '');
  // 409 뒤 다시 불러와 version이 바뀌면 칸도 새 값으로 — 옛 칸 그대로 다시 저장하면 다른 곳의 변경을 덮어쓴다(#270 리뷰).
  const [seenVersion, setSeenVersion] = useState(b.version);
  if (b.version !== seenVersion) {
    setSeenVersion(b.version);
    setDate(first.date);
    setTimes({ from: first.from, to: first.to });
    setMemo(b.memo ?? '');
  }
  const [error, setError] = useState<string | null>(null);
  // 응답을 못 받으면 같은 내용·같은 키로 다시(설계 05 D5).
  const key = useRetryKey();
  const starts = appointmentStartTimes(date, businessHours);
  const ends = blockEndChoices(times.from);
  const { startAt, endAt } = blockDraftPeriod(b, date, times);

  const save = async () => {
    if (busy) return;
    const change = blockChangeOf(b, { startAt, endAt, memo });
    if (!change) return onCancel();
    setBusy(true);
    setError(null);
    const r = await api.updateBlock(b.id, change, { idempotencyKey: key.keyFor(`${b.id}|${JSON.stringify(change)}`) });
    setBusy(false);
    if (r.ok) {
      key.settle();
      return onSaved();
    }
    if (r.reason !== 'NETWORK') key.settle();
    // 이미 지워졌으면 다시 불러오는 동안 패널이 닫힌다 — 안내할 자리가 없어 문구를 두지 않는다(#270 리뷰).
    if (r.reason === 'NOT_FOUND') return onGone();
    if (r.reason === 'VERSION_CONFLICT') onGone();
    setError(
      r.reason === 'VERSION_CONFLICT'
        ? '그사이 다른 곳에서 이 관리 불가 시간이 바뀌었어요. 다시 불러왔으니 확인해 주세요.'
        : r.reason === 'INVALID_INPUT'
          ? '시작과 끝 시각을 확인해 주세요.'
          : rejectText(r.reason),
    );
  };

  return (
    <>
      <ResponsiveSidePanel.Body className={cn(sheetBodyClass(phone), 'gap-3.5')} style={{ maskImage: 'none' }}>
        {first.oneDay ? (
          <>
            <div className="grid gap-1.5">
              <label htmlFor="block-edit-date" className="text-sm font-bold text-ink">
                날짜
              </label>
              <DateField id="block-edit-date" popoverContainer={phone ? datePopoverContainer : undefined} value={date} onChange={setDate} />
            </div>
            <div className="flex gap-2.5">
              <div className="grid min-w-0 flex-1 gap-1.5">
                <label htmlFor="block-edit-from" className="text-sm font-bold text-ink">
                  시작
                </label>
                <TimeField
                  id="block-edit-from"
                  value={times.from}
                  options={starts.all}
                  inside={starts.inside}
                  phone={phone}
                  onChange={(from) => setTimes(({ to }) => ({ from, to: toMin(to) > toMin(from) ? to : fromMin(Math.min(toMin(from) + 60, 24 * 60)) }))}
                />
              </div>
              <div className="grid min-w-0 flex-1 gap-1.5">
                <label htmlFor="block-edit-to" className="text-sm font-bold text-ink">
                  끝
                </label>
                <TimeField id="block-edit-to" name="끝" value={times.to} options={ends} phone={phone} onChange={(to) => setTimes(({ from }) => ({ from, to }))} />
              </div>
            </div>
          </>
        ) : (
          <>
            <b className="text-lg tabular-nums">{blockPeriodText(b)}</b>
            <p className="text-sm text-ink-soft">여러 날에 걸친 시간은 여기서 메모만 바꿀 수 있어요.</p>
          </>
        )}
        <Field.Root>
          <Field.Header>
            <Field.Label>
              메모 <Field.IndicatorText>(선택)</Field.IndicatorText>
            </Field.Label>
          </Field.Header>
          <TextField.Root size="large">
            <TextField.Input value={memo} onChange={(e) => setMemo(e.target.value)} />
          </TextField.Root>
        </Field.Root>
        {error && (
          <Callout.Root tone="critical" role="alert">
            <Callout.Content>
              <Callout.Title>저장하지 못했어요</Callout.Title>
              <Callout.Description>{error}</Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
      </ResponsiveSidePanel.Body>
      <ResponsiveSidePanel.Footer className={cn(sheetFootClass(phone), 'gap-[5px]')}>
        <ActionButton variant="neutralWeak" size={phone ? 'large' : 'medium'} flexGrow={1} disabled={busy} onClick={onCancel}>
          그만두기
        </ActionButton>
        <ActionButton variant="brandSolid" size={phone ? 'large' : 'medium'} flexGrow={1} loading={busy} onClick={save}>
          저장
        </ActionButton>
      </ResponsiveSidePanel.Footer>
      {phone && <div ref={datePopoverContainer} />}
    </>
  );
}
