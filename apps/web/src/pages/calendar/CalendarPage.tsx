// 캘린더 보기 (BEA-175, 기능 2A-3.1, 화면 설계서 W1, 디자인 w1.png).
// 완료 조건: 주·월 전환 / 관리·준비·차단을 다르게 표시 / 예약 카드에 고객·메뉴·담당자, 누르면 메모.
// 보기와 날짜는 주소(?view=week|month&date=YYYY-MM-DD)에 둔다 — 개인정보가 아니고, 새로고침·뒤로 가기에도 유지된다.
// 폰: 제목 위 매장 이름, 제목 + 주·월. ‹ ›가 없어 7일 띠·달력을 밀어 이동하고 제목을 누르면 오늘(11/21 옵마 결정). `+ 예약`은 떠 있는 버튼.
// 웹: 제목 ‹ 오늘 › … 주·월 · `+ 예약`, 담당자 칩. `+ 예약`·빈 칸 누르기 → 예약 넣기(W3).
import {
  ActionButton,
  Icon,
  PrefixIcon,
  Chip,
  RadioGroupItemHiddenInput,
  SegmentedControl,
  SegmentedControlItemHiddenInput,
  Snackbar,
  useSnackbarAdapter,
} from '@seed-design/react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useShopName } from '@/components/layout/AppShell';
import { ErrorState, LoadingState } from '@/components/states/DataState';
import { useCalendarApi, useHasCalendarApiProvider } from '@/features/calendar/api';
import { rejectText } from '@/features/calendar/bookingText';
import {
  addDays,
  addMonths,
  forStaff,
  isShown,
  UNASSIGNED_LANE,
  monthGrid,
  shopDate,
  weekDays,
  weekTitle,
  type AppointmentStatus,
  type CalendarAppointment,
  type Staff,
} from '@/features/calendar/model';
import { useIsPhone } from '@/lib/useLayout';
import { FAKE_API } from '@/lib/apiMode';
import { cn } from '@/lib/utils';
import { AppointmentPanel, PANEL_WIDTH, type PanelTab } from './AppointmentPanel';
import { BlockPanel } from './BlockPanel';
import { EntrySheet, type EntryStart, type SaveNotice } from './EntrySheet';
import { MonthView } from './MonthView';
import { WeekStrip } from './WeekStrip';
import { WeekView } from './WeekView';
import { useCalendarRead } from './useCalendarRead';

type View = 'week' | 'month';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 주소의 날짜가 실제 있는 날인지(2026-02-30·2026-99-99는 아님). 아니면 오늘로 본다. */
export function validDate(raw: string | null): raw is string {
  if (!raw || !DATE_RE.test(raw)) return false;
  const t = Date.parse(`${raw}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === raw;
}

/** 제목: 주는 "11월 넷째 주", 월은 "2026년 11월"(화면 설계서 W1). */
function title(view: View, date: string): string {
  const [y, m] = date.split('-').map(Number);
  return view === 'month' ? `${y}년 ${m}월` : weekTitle(date);
}

const ALL = 'all';
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** 상태를 바꾼 뒤 스낵바 문구(설계서 W2 "완료로 표시했어요 · 되돌리기"). */
const STATUS_DONE: Record<AppointmentStatus, string> = {
  scheduled: '예정으로 되돌렸어요',
  completed: '완료로 표시했어요',
  no_show: '노쇼로 표시했어요',
  cancelled: '예약을 취소했어요',
  voided: '되돌렸어요', // 원장이 고르는 상태가 아님(업무 되돌리기 전용) — 형식을 맞추려고만
};

export function CalendarPage() {
  // 스낵바(상태 바꾼 뒤 되돌리기)는 캘린더 화면 안에서만 쓴다.
  return (
    <Snackbar.RootProvider>
      <CalendarScreen />
    </Snackbar.RootProvider>
  );
}

function CalendarScreen() {
  const snackbar = useSnackbarAdapter();
  const api = useCalendarApi();
  const hasApiProvider = useHasCalendarApiProvider();
  const canEnter = FAKE_API || hasApiProvider || api.persistsAppointments === true;
  const shopName = useShopName();
  // 폰은 주 보기를 7일 띠 + 고른 날 하루 시간표로, 월 보기를 예약 수 + 아래 목록으로(설계 D4: 부품이 다른 곳만 JS로).
  const phone = useIsPhone();
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'month' ? 'month' : 'week';
  const raw = params.get('date');
  const today = shopDate(Date.now());
  const date = validDate(raw) ? raw : today;
  const days = view === 'week' ? weekDays(date) : monthGrid(date);
  const from = days[0]!;
  const to = days[days.length - 1]!;

  const { data, loading, failed, reload, resources, appointmentsReady, appointmentsLoading, availabilityReady } = useCalendarRead(api, from, to);
  // 연 예약은 주소에 둔다 — 고객 상세로 갔다가 뒤로 오면 다시 열린다(QA-11). 기록은 늘리지 않는다(replace).
  const openId = params.get('appointment');
  const setOpenId = (id: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (id) next.set('appointment', id);
        else next.delete('appointment');
        return next;
      },
      { replace: true },
    );
  // 저장 뒤 "새로 겹치는 예약" 안내로 열면 비교 탭(기존 예약)부터(설계 12 §5-1).
  const [openTab, setOpenTab] = useState<PanelTab>('request');
  // 관리 불가 시간 보기·지우기(W4). 창구가 지원할 때만 칸을 누를 수 있다.
  const [blockId, setBlockId] = useState<string | null>(null);
  const [entry, setEntry] = useState<EntryStart | null>(null);
  // W2 [바꾸기]: 주소에서 연 예약(appointment)이 빠진 뒤에 편집을 연다. 같이 열면 폰 편집창이 뒤로가기용 기록을
  // 아직 안 바뀐 주소(예약 열림)로 넣어 상세가 다시 열리고, 편집은 그 뒤에 숨어 [바꾸기]만 회색으로 멈췄다(12/21 사용자 QA).
  const [editNext, setEditNext] = useState<EntryStart | null>(null);
  useEffect(() => {
    if (!editNext || openId !== null) return;
    setEntry(editNext);
    setEditNext(null);
  }, [editNext, openId]);
  // 닫히면 누른 예약 칸으로 초점을 돌려준다(키보드 사용자, 설계 §6).
  const opener = useRef<HTMLElement | null>(null);
  const setOpen = (a: CalendarAppointment | null) => {
    if (a) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // 패널은 한 번에 하나 — 관리 불가 시간 패널이 열려 있으면 닫는다(#86 리뷰).
      setBlockId(null);
    }
    setOpenId(a?.id ?? null);
    setOpenTab('request');
    if (!a && !entry) requestAnimationFrame(() => opener.current?.focus());
  };
  // 담당자 거르기(W1). 주소에 두지 않는다 — 화면 안 보기 상태.
  const [staffId, setStaffId] = useState<string>(ALL);
  // 폰 배치엔 담당자 칩이 없으므로 거르기를 쓰지 않는다 — 웹에서 고른 뒤 폭이 좁아져도 다른 담당자 예약이 숨지 않게(#66 리뷰).
  const selectedStaff = staffId === UNASSIGNED_LANE || data?.staff.some((s) => s.id === staffId) ? staffId : ALL;
  const shown = data ? forStaff(data, phone || selectedStaff === ALL ? null : selectedStaff) : null;
  const open = data?.appointments.find((a) => a.id === openId) ?? null;
  const openBlock =
    api.supportsBlocks === true && !entry
      ? (b: { id: string }) => {
          setOpenId(null);
          setBlockId(b.id);
        }
      : undefined;

  const go = (next: Partial<{ view: View; date: string }>) =>
    setParams({ view: next.view ?? view, date: next.date ?? date, ...(openId && { appointment: openId }) }, { replace: true });
  const step = (n: number) => go({ date: view === 'week' ? addDays(date, 7 * n) : addMonths(date, n) });

  const staffName = (id: string | null) => (id === null ? '미지정' : data?.staff.find((s) => s.id === id)?.name ?? '담당자 미상');
  const newEntry = (start?: Partial<EntryStart>) => {
    // 예약 넣기를 열면 관리 불가 시간 패널은 닫는다(#86 리뷰).
    setBlockId(null);
    if (openId !== null) {
      setOpenId(null);
      // 상세 뒤에 보존한 폼이 있으면 이어서 입력한다.
      if (entry) return;
    }
    // 바꾸기(편집) 중에는 빈 칸·+ 예약으로 폼을 바꾸지 않는다 — 바꾼 입력이 확인 없이 사라지지 않게(#77 리뷰).
    // 새 예약은 편집을 닫은 뒤(바꾼 게 있으면 닫기 확인) 연다.
    if (entry?.editId) return;
    // `+ 예약`은 보고 있는 날짜만 채우고 시각은 원장이 고른다. 빈 칸은 그 날짜·시각·담당자 열(설계 06 D1).
    setEntry({
      date: start?.date ?? date,
      time: start?.time ?? null,
      staffId: start?.staffId ?? (staffId === ALL ? null : staffId),
      customer: start?.customer,
    });
  };

  // 고객 상세(W6) `예약 넣기`로 왔으면 그 고객을 채운 예약 넣기를 연다. 한 번 열면 기록 상태를 지워 뒤로·새로고침에 다시 열리지 않게.
  const location = useLocation();
  const navigate = useNavigate();
  const entryFor = (location.state as { entryFor?: EntryStart['customer'] } | null)?.entryFor;
  useEffect(() => {
    if (!entryFor || !canEnter) return;
    newEntry({ customer: entryFor });
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [entryFor, canEnter]);

  const changeStatus = async (a: CalendarAppointment, to: AppointmentStatus) => {
    const reason = (r: { reason: Parameters<typeof rejectText>[0] }) => rejectText(r.reason);
    const r = await api.setStatus(a.id, to);
    if (!r.ok) {
      // 그사이 바뀌었거나 없어졌으면 최신으로 다시 읽는다(설계 05 D4).
      if (r.reason === 'VERSION_CONFLICT' || r.reason === 'NOT_FOUND') reload();
      return reason(r);
    }
    // 저장되면 패널을 닫고 스낵바로 알린다 — "되돌리기"는 이전 상태로(설계서 W2, 11/22 옵마).
    const from = a.status;
    setOpen(null);
    reload();
    let undoStarted = false;
    // 취소를 되살려 겹치면(rev.3.1 — 막지 않음) 겹침을 함께 알린다. 캘린더에는 빨간 겹침으로 보인다.
    const overlapNote = r.value.warnings.some((w) => w.code === 'OVERLAP_APPOINTMENT' || w.code === 'OVERLAP_BLOCK') ? ' · 겹치는 일정이 있어요' : '';
    // 관리 완료를 되돌리면 차감은 자동으로 지우지 않는다(rev.3.1 §5.3-2) — 지갑에서 확인하도록 알린다. 차감취소는 S4 이월.
    const revertNote = [
      r.value.warnings.some((w) => w.code === 'LINKED_DEDUCTION_REMAINS') && ' · 연결된 차감은 그대로예요(고객 지갑에서 확인해 주세요)',
      r.value.warnings.some((w) => w.code === 'POST_VISIT_ALREADY_SENT') && ' · 사후 문자는 이미 나갔어요',
    ].filter(Boolean).join('');
    show(`${STATUS_DONE[to]}${overlapNote}${revertNote}`, async () => {
      if (undoStarted) return;
      undoStarted = true;
      try {
        const back = await api.setStatus(a.id, from);
        if (!back.ok) show(`되돌리지 못했어요. ${reason(back)}`);
      } catch {
        show('되돌리지 못했어요. 잠시 뒤 다시 시도해 주세요.');
      }
      reload();
    });
    return null;
  };

  /** 스낵바 하나. undo가 있으면 버튼(기본 "되돌리기"). 빨강은 critical(기본: 버튼 없는 실패 알림). */
  function show(message: string, undo?: () => void, { label = '되돌리기', critical = !undo }: { label?: string; critical?: boolean } = {}) {
    snackbar.create({
      render: () => (
        <Snackbar.Root variant={critical ? 'critical' : 'default'} className="!pointer-events-none">
          <Snackbar.Content>
            <Snackbar.Message>{message}</Snackbar.Message>
          </Snackbar.Content>
          {undo && (
            <Snackbar.ActionButton className="pointer-events-auto" onClick={undo}>
              {label}
            </Snackbar.ActionButton>
          )}
        </Snackbar.Root>
      ),
    });
  }

  /** 저장 뒤 안내(설계 12 §5-1): 미리 보기에 없던 경고만. 겹침이면 누르면 예약 상세의 기존 예약 탭. */
  const savedNotice = ({ appointmentId, fresh, sms }: SaveNotice) => {
    // 확정(변경) 문자 결과는 맨 뒤 한 줄(M7-F2). 경고가 없으면 그것만 붙인다.
    if (fresh.length === 0) return show(sms ? `저장했어요 · ${sms}` : '저장했어요', undefined, { critical: false });
    const appts = fresh.find((w) => w.code === 'OVERLAP_APPOINTMENT')?.relatedIds.length ?? 0;
    const parts = [
      appts > 0 && `새로 겹치는 예약 ${appts}건`,
      fresh.some((w) => w.code === 'OVERLAP_BLOCK') && '관리 불가 시간과 겹침',
      fresh.some((w) => w.code === 'OUTSIDE_BUSINESS_HOURS') && '영업시간 밖',
      fresh.some((w) => w.code === 'CLOSED_DAY') && '휴무일',
      fresh.some((w) => w.code === 'PRE_VISIT_ALREADY_SENT') && '변경 전 시각으로 사전 안내가 발송됐어요',
      sms,
    ].filter(Boolean);
    const openDetail = () => {
      setEntry(null);
      setBlockId(null);
      setOpenId(appointmentId);
      setOpenTab(appts > 0 ? 'existing' : 'request');
    };
    show(`저장했어요 · ${parts.join(' · ')}`, openDetail, { label: '보기', critical: true });
  };

  const segment = (
    // 세그먼트는 기본으로 줄 전체 폭 — 내용만큼만 쓰도록 감싼다(폭을 고정하면 표시 막대 위치가 어긋난다).
    <div className="w-fit">
      <SegmentedControl.Root aria-label="보기" value={view} onValueChange={(v) => go({ view: v as View })}>
        <SegmentedControl.Indicator />
        {(['week', 'month'] as const).map((v) => (
          <SegmentedControl.Item key={v} value={v} className="min-w-0 px-3.5">
            <SegmentedControlItemHiddenInput />
            {v === 'week' ? '주' : '월'}
          </SegmentedControl.Item>
        ))}
      </SegmentedControl.Root>
    </div>
  );

  return (
    // 웹 패널은 모달이 아니라 격자 위에 뜨므로, 열려 있는 동안 패널 폭만큼 오른쪽을 비워 격자를 좁힌다(설계 §6, 디자인 padding-right 424px).
    <div
      className={cn('flex flex-col', !phone && 'gap-[18px] p-6')}
      style={(open || entry || blockId) && !phone ? { paddingRight: PANEL_WIDTH + 24 } : undefined}
    >
      <h1 className="sr-only">캘린더</h1>
      {phone ? (
        <div className="grid gap-0.5 px-5 pt-[22px] pb-1.5">
          <p className="justify-self-start text-sm font-bold text-ink-soft" aria-label="매장">
            {shopName}
          </p>
          <div className="flex items-center justify-between gap-2">
            {/* 폰엔 ‹ 오늘 ›가 없다 — 제목을 누르면 오늘로 */}
            <button type="button" onClick={() => go({ date: today })} aria-label={`${title(view, date)} · 오늘로`}>
              <h2 className="text-2xl leading-[1.3] font-bold tracking-[-0.03em]" aria-live="polite">
                {title(view, date)}
              </h2>
            </button>
            {segment}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-[32px] leading-[1.2] font-bold tracking-[-0.03em]" aria-live="polite">
            {title(view, date)}
          </h2>
          <ActionButton
            variant="ghost"
            size="medium"
            layout="iconOnly"
            aria-label={view === 'week' ? '이전 주' : '이전 달'}
            onClick={() => step(-1)}
          >
            <Icon svg={<ChevronLeft />} />
          </ActionButton>
          <ActionButton variant="neutralWeak" size="small" onClick={() => go({ date: today })}>
            오늘
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="medium"
            layout="iconOnly"
            aria-label={view === 'week' ? '다음 주' : '다음 달'}
            onClick={() => step(1)}
          >
            <Icon svg={<ChevronRight />} />
          </ActionButton>
          <span className="flex-1" />
          {segment}
          {canEnter && (
            <ActionButton variant="brandSolid" size="medium" onClick={() => newEntry()}>
              <PrefixIcon svg={<Plus />} />
              예약
            </ActionButton>
          )}
        </div>
      )}

      {!phone && data && <StaffFilter staff={data.staff} unassigned={view === 'week' && data.appointments.some((a) => isShown(a) && a.staffId === null)} value={selectedStaff} onChange={setStaffId} />}

      {loading && <LoadingState shape="calendar" />}
      {failed && <ErrorState onRetry={reload} />}
      {resources.map(({ label, status, retry, note }) => status !== 'ok' && (
        <p key={label} role="status" className={cn('text-sm text-ink-soft', phone && 'px-5')}>
          {status === 'loading' ? `${label} 불러오는 중…` : `${label} 조회를 완료하지 못했어요. ${note ?? ''}`}
          {status === 'error' && <button type="button" className="font-bold underline" onClick={retry}>다시 불러오기</button>}
        </p>
      ))}
      {shown && view === 'week' && (
        <>
          {phone && <WeekStrip days={days} data={shown} selected={date} today={today} appointmentsReady={appointmentsReady} onPick={(d) => go({ date: d })} onStep={step} />}
          {appointmentsLoading ? <LoadingState shape="calendar" label="시간표를 불러오는 중…" /> : <WeekView
            days={phone ? [date] : days}
            data={shown}
            today={today}
            now={Date.now()}
            openId={openId}
            editingId={entry?.editId}
            onOpen={setOpen}
            onOpenBlock={openBlock}
            staffName={staffName}
            phone={phone}
            focusDate={date}
            onEmpty={canEnter && availabilityReady ? (d, minute, lane) => newEntry({ date: d, time: hhmm(minute), staffId: lane }) : undefined}
          />}
        </>
      )}
      {shown && view === 'month' && (
        <MonthView
          days={days}
          month={date.slice(0, 7)}
          data={shown}
          today={today}
          onOpen={setOpen}
          onOpenBlock={openBlock}
          phone={phone}
          selected={date}
          appointmentsReady={appointmentsReady}
          onPick={(d) => go({ date: d })}
          onStep={step}
          staffName={shown.staff.length > 1 ? staffName : undefined}
        />
      )}

      <BlockPanel
        block={data?.blocks.find((b) => b.id === blockId) ?? null}
        data={data}
        onClose={() => setBlockId(null)}
        onRemoved={(reloadOnly) => {
          if (!reloadOnly) setBlockId(null);
          reload();
        }}
      />
      <AppointmentPanel
        appointment={open}
        staffName={staffName}
        appointments={data?.appointments ?? []}
        blocks={data?.blocks ?? []}
        initialTab={openTab}
        onClose={() => setOpen(null)}
        onStatus={changeStatus}
        editDisabled={entry !== null}
        editPending={editNext !== null}
        // W2 바꾸기 → 같은 자리에서 W3 편집(설계 06 D4). 닫으면 이 예약 보기로 돌아온다.
        onEdit={
          canEnter
            ? (a) => {
                setOpenId(null);
                setEditNext({ date: shopDate(Date.parse(a.startAt)), time: null, staffId: a.staffId, editId: a.id });
              }
            : undefined
        }
      />
      <EntrySheet
        start={entry}
        suspended={open !== null}
        staff={data?.staff ?? []}
        businessHours={data?.businessHours ?? null}
        onClose={() => {
          // 바꾸기를 닫으면 원래 예약 보기(W2)로 돌아간다(설계 06 D4).
          if (entry?.editId) setOpenId(entry.editId);
          setEntry(null);
        }}
        onSaved={(d, saved) => {
          setEntry(null);
          go({ date: d });
          reload();
          if (saved) savedNotice(saved);
        }}
      />
      {/* 패널이 열려 있으면 알림을 웹 패널 왼쪽이나 폰 시트 위쪽에 둔다.
          폰은 떠 있는 `+ 예약`(bottom-24 + 52px) 위에 둔다 — 겹치면 알림이 사라지는 순간 [되돌리기]를 누른 손가락이 예약 넣기를 연다(12/21 사용자 QA). */}
      <Snackbar.Region
        className={cn('!pointer-events-none md:!bottom-0', open || entry ? '!top-0 !bottom-auto md:!top-auto' : phone && canEnter ? '!bottom-[156px]' : '!bottom-[74px]')}
        style={open || entry ? { right: phone ? undefined : PANEL_WIDTH } : undefined}
      >
        <Snackbar.Renderer />
      </Snackbar.Region>
      {/* + 예약: 폰은 오른쪽 아래 떠 있는 버튼(디자인 .fab — 탭 바 위 오른쪽 18px), 웹은 제목 줄 오른쪽(설계서 W1). */}
      {phone && canEnter && (
        <button
          type="button"
          onClick={() => newEntry()}
          className="fixed right-[18px] bottom-24 z-20 inline-flex h-[52px] items-center gap-1.5 rounded-[26px] bg-brand pr-5 pl-4 text-base font-bold text-on-brand shadow-lg"
        >
          <Plus aria-hidden size={20} strokeWidth={2.25} />
          예약
        </button>
      )}
    </div>
  );
}

/** 담당자 칩 "전체 · 박원장 · 이실장"(W1) + 칸 위치 안내. 담당자가 1명이면 숨긴다. */
function StaffFilter({ staff, unassigned, value, onChange }: { staff: Staff[]; unassigned: boolean; value: string; onChange: (id: string) => void }) {
  if (staff.length <= 1) return null;
  // ASSUMPTION: 3명 이상이면 "칸 왼쪽부터 A, B, C"(디자인은 2명 예시만). 미지정 예약이 있으면 맨 오른쪽 "미지정" 열.
  const names = [...staff.map((s) => s.name), ...(unassigned ? ['미지정'] : [])];
  const hint = names.length === 2 ? `칸 왼쪽이 ${names[0]}, 오른쪽이 ${names[1]}` : `칸 왼쪽부터 ${names.join(', ')}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Chip.RadioRoot aria-label="담당자" value={value} onValueChange={onChange} className="flex flex-wrap gap-2">
        {[{ id: ALL, name: '전체' }, ...staff].map((s) => (
          <Chip.RadioItem key={s.id} value={s.id} variant="outlineStrong" size="medium">
            <RadioGroupItemHiddenInput />
            <Chip.Label>{s.name}</Chip.Label>
          </Chip.RadioItem>
        ))}
      </Chip.RadioRoot>
      {value === ALL && <span className="ml-2 text-sm text-ink-soft">{hint}</span>}
    </div>
  );
}
