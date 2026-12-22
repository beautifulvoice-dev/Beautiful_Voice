// 예약 넣기 W3 · 관리 불가 시간 W4 (화면 설계서 §4 F1·§5 W3·W4, 디자인 w2.png 가운데·오른쪽). 한 시트를 세그먼트 `예약 · 관리 불가 시간`으로 바꾼다.
// W4는 창구가 관리 불가 시간을 지원할 때 켠다(api.supportsBlocks) — 실제 API(BEA-179 서버)와 가짜 저장소 모두.
// rev.3.1(설계 12 §5-1): 예약은 겹침·차단·영업시간 밖·휴무여도 저장한다. 입력이 바뀌면 서버 미리 보기(preview-warnings)로
// 경고를 폼 안에 빨갛게 보이고, 저장 버튼 하나로 저장한다. 저장 응답의 경고가 미리 보기보다 늘었으면 화면(CalendarPage)이 알린다.
// 관리 불가 시간은 겹치는 예약을 막지 않고 미리 알린다(결정 R50).
import type { BookingWarning } from '@bv/contracts';
import { normalizePhone } from '@bv/customers';
import type { Candidate } from '@bv/customers/duplicates';
import {
  ActionButton,
  AlertDialog,
  Icon,
  Callout,
  CheckboxHiddenInput,
  Chip,
  Field,
  RadioGroupItemHiddenInput,
  ResponsiveSidePanel,
  SegmentedControl,
  SegmentedControlItemHiddenInput,
  Switch,
  TextField,
} from '@seed-design/react';
import { CalendarDays, Minus, Plus, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEventHandler } from 'react';
import { UnsavedChangesDialog } from '@/components/UnsavedChangesDialog';
import { useCalendarApi, type AppointmentChange, type NewAppointment, type SavedAppointment, type WarningPreview } from '@/features/calendar/api';
import { confirmationSmsText, newWarnings, occupancyText, rejectText, shopIso, shortDate, warningText } from '@/features/calendar/bookingText';
import {
  addDays,
  businessWindowsForDate,
  isShown,
  overlappingBlocks,
  shopDate,
  shopTime,
  startTimes,
  appointmentStartTimes,
  type CalendarAppointment,
  type CalendarData,
  type Staff,
} from '@/features/calendar/model';
import { CustomerPhoneInUseError, CustomerValidationError, useCustomerApi } from '@/features/customers/api';
import { HttpError, NetworkError } from '@/lib/http';
import { useEditorNavigation } from '@/lib/useEditorNavigation';
import { useRetryKey } from '@/lib/retryKey';
import { useIsPhone } from '@/lib/useLayout';
import { useLoad } from '@/lib/useLoad';
import { cn } from '@/lib/utils';
import { AppointmentTimeField, DateField, TimeField } from '@/components/DateTimeFields';
import { CalendarConfirmTitle, CalendarSheet, calendarIconButtonClass, sheetBodyClass, sheetFootClass, sheetHeadClass, titleClass } from './Sheet';
import { LoadingState } from '@/components/states/DataState';

export interface EntryStart {
  /** 매장 날짜 'YYYY-MM-DD'. */
  date: string;
  /** 'HH:MM'. null = `+ 예약`으로 열었다 — 시각은 원장이 직접 고른다(설계 06 D1). */
  time: string | null;
  staffId: string | null;
  /** 고객 상세(W6)의 `예약 넣기`로 열면 그 고객이 골라져 있다. */
  customer?: { id: string; name: string; phone: string | null };
  /** 있으면 W2 "바꾸기" — 이 예약의 최신 상세를 읽어 편집한다(설계 06 ①·D4). */
  editId?: string;
}

interface Props {
  start: EntryStart | null;
  suspended?: boolean;
  staff: Staff[];
  /** 시작 시각 목록(영업시간 안 15분)을 만드는 데 쓴다. 없으면 09:00~21:00. */
  businessHours?: CalendarData['businessHours'];
  onClose: () => void;
  /** 저장했다 — 캘린더를 다시 불러오고 그 날로 간다. 예약이면 저장한 예약과 미리 보기에 없던 새 경고. */
  onSaved: (date: string, saved?: SaveNotice) => void;
}

/** 저장 뒤 안내(설계 12 §5-1): 미리 보기에 없던 경고가 있으면 "저장했어요 · 새로 겹치는 예약 N건". */
export interface SaveNotice {
  appointmentId: string;
  fresh: BookingWarning[];
  /** 확정(변경) 문자 한 줄 — "확정 문자를 보내요", "번호가 없어 확정 문자는 안 보내요" 등. 없으면 안내하지 않는다. */
  sms?: string | null;
}

type Kind = 'appointment' | 'block';

export function EntrySheet({ start, suspended = false, staff, businessHours = null, onClose, onSaved }: Props) {
  const phone = useIsPhone();
  const api = useCalendarApi();
  const blocksOn = api.supportsBlocks === true;
  const [kind, setKind] = useState<Kind>('appointment');
  useEffect(() => {
    // 닫히면 다음에 열 때 예약부터
    if (!start) setKind('appointment');
  }, [start]);
  // 입력을 바꿨으면 닫기 전에 묻는다(설계 06 D4). 저장 중에는 닫지 않는다.
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState(false);
  // 입력이 있는데 예약 ↔ 관리 불가를 바꾸면 그 입력이 사라진다 — 먼저 묻는다(#76 리뷰, 닫기 확인과 같은 규칙).
  const [pendingKind, setPendingKind] = useState<Kind | null>(null);
  const switchKind = (next: Kind) => {
    if (saving.current || next === kind) return;
    if (dirty) setPendingKind(next);
    else setKind(next);
  };
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const lastInput = useRef<HTMLElement | null>(null);
  const rememberFocus: FocusEventHandler<HTMLDivElement> = (event) => {
    if (event.target instanceof HTMLElement) lastInput.current = event.target;
  };
  const { blocker, closingWithBack, finish } = useEditorNavigation({ open: start !== null, dirty, busy, phone, onBack: back });
  const setSaving = (next: boolean) => {
    saving.current = next;
    setBusy(next);
  };
  const close = () => {
    if (saving.current) return;
    if (dirty) setAsking(true);
    else finish(back);
  };
  function reset() {
    setDirty(false);
    setAsking(false);
    setPendingKind(null);
    setKind('appointment');
    lastInput.current = null;
  }
  function back() {
    reset();
    onClose();
  }
  const blocked = !busy && blocker.state === 'blocked';
  const keep = () => {
    if (blocker.state === 'blocked') blocker.reset();
    setAsking(false);
  };
  const discard = () => {
    if (saving.current) return;
    if (blocker.state === 'blocked') {
      reset();
      blocker.proceed();
    } else finish(back);
  };
  return (
    <CalendarSheet open={start !== null && !suspended} onClose={close} full keepMounted={start !== null}>
      {start && (
        <>
          <ResponsiveSidePanel.Header className={sheetHeadClass(phone)}>
            <div className="flex items-center justify-between gap-2">
              <ResponsiveSidePanel.Title className={cn(titleClass, 'text-xl font-bold tracking-[-0.02em]')}>
                {start.editId ? '예약 바꾸기' : kind === 'appointment' ? '예약 넣기' : '관리 불가 시간'}
              </ResponsiveSidePanel.Title>
              <ActionButton variant="ghost" size="small" layout="iconOnly" className={calendarIconButtonClass} aria-label="닫기" disabled={busy} onClick={close}>
                <Icon svg={<X />} />
              </ActionButton>
            </div>
            {!start.editId && (
              <>
                <SegmentedControl.Root aria-label="종류" value={kind} onValueChange={(v) => switchKind(v as Kind)} className="w-full">
                  <SegmentedControl.Indicator />
                  <SegmentedControl.Item value="appointment" disabled={busy}>
                    <SegmentedControlItemHiddenInput />
                    예약
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="block" disabled={!blocksOn || busy}>
                    <SegmentedControlItemHiddenInput />
                    관리 불가 시간
                  </SegmentedControl.Item>
                </SegmentedControl.Root>
                {!blocksOn && <p className="text-sm text-ink-soft">관리 불가 시간 넣기는 곧 열려요.</p>}
              </>
            )}
          </ResponsiveSidePanel.Header>
          {!start.editId && kind === 'block' ? (
            <BlockForm
              start={start}
              staff={staff}
              businessHours={businessHours}
              onDirty={setDirty}
              onFieldFocus={rememberFocus}
              busy={busy}
              saving={saving}
              setSaving={setSaving}
              onSaved={(d) => finish(() => {
                reset();
                onSaved(d);
              })}
            />
          ) : (
            <AppointmentForm
              key={start.editId ?? 'new'}
              start={start}
              staff={staff}
              businessHours={businessHours}
              onDirty={setDirty}
              onFieldFocus={rememberFocus}
              busy={busy}
              saving={saving}
              setSaving={setSaving}
              onSaved={(d, saved) => finish(() => {
                reset();
                onSaved(d, saved);
              })}
            />
          )}
          <AlertDialog.Root open={pendingKind !== null} onOpenChange={(open) => !open && setPendingKind(null)}>
            <AlertDialog.Backdrop />
            <AlertDialog.Positioner>
              <AlertDialog.Content>
                <AlertDialog.Header>
                  <CalendarConfirmTitle>
                    입력한 내용이 사라져요. {pendingKind === 'block' ? '관리 불가 시간' : '예약'}으로 바꿀까요?
                  </CalendarConfirmTitle>
                </AlertDialog.Header>
                <AlertDialog.Footer className="gap-[5px]">
                  <AlertDialog.Action asChild>
                    <ActionButton variant="neutralWeak" size="large" flexGrow={1}>
                      계속 입력
                    </ActionButton>
                  </AlertDialog.Action>
                  <ActionButton
                    variant="criticalSolid"
                    size="large"
                    flexGrow={1}
                    onClick={() => {
                      if (!pendingKind) return;
                      setDirty(false);
                      setKind(pendingKind);
                      setPendingKind(null);
                    }}
                  >
                    바꾸기
                  </ActionButton>
                </AlertDialog.Footer>
              </AlertDialog.Content>
            </AlertDialog.Positioner>
          </AlertDialog.Root>
          <UnsavedChangesDialog open={asking || blocked} leaving={blocked && !closingWithBack} returnFocus={lastInput} onKeep={keep} onDiscard={discard} />
        </>
      )}
    </CalendarSheet>
  );
}

// ── W3 예약 넣기 ─────────────────────────────────────────

/** 고른 고객. id가 null이면 아직 등록 전인 새 고객(이름만). */
type Picked = { id: string | null; name: string; phone: string | null };

const DEFAULT_DURATION = 60;
/**
 * 메뉴가 없으면 정리 시간 기본 10분. 요청에 명시한다 — 생략하면 서버는 0분(설계 06 ④).
 * ASSUMPTION: 옛 "준비 기본 10분"(PM 메모 닫힌 항목)을 rev.3.1 정리 시간에 그대로 옮긴다.
 */
const DEFAULT_CLEANUP = 10;
/** 담당자 칩 "미지정"(rev.3.1). 빈 문자열('')은 아직 안 고름. */
const UNASSIGNED = 'unassigned';
/** 입력을 멈추고 이만큼 지나면 경고 미리 보기를 부른다. */
const PREVIEW_DELAY_MS = 250;
/** 고객 검색은 두 글자부터(설계 06 ②). */
const MIN_QUERY = 2;

const CUSTOMER_SAVED_TEXT = '고객은 등록됐어요. 예약은 저장되지 않았어요.';
/** 예약 응답을 못 받음 — 저장됐을 수도 있다. 단정하지 않고, 다시 저장하면 같은 요청으로 확인한다(#74 리뷰). */
const APPOINTMENT_UNKNOWN_TEXT = '예약이 저장됐는지 확인하지 못했어요. 다시 저장하면 같은 요청으로 확인해요.';
const NETWORK_TEXT = '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.';
/** 바꾸기: 그사이 다른 곳에서 바뀜(409). 입력은 두고 최신 값을 불러와 확인한 뒤 다시 저장한다(설계 05 D4·06 거부 표). */
const EDIT_CONFLICT_TEXT = '그사이 다른 곳에서 이 예약이 바뀌었어요. 최신 값을 불러와 확인한 뒤 다시 저장해 주세요.';
const EDIT_UNKNOWN_TEXT = '바꾼 내용이 저장됐는지 확인하지 못했어요. 다시 저장하면 같은 요청으로 확인해요.';
const EDIT_KEYS = ['customerId', 'menuId', 'staffId', 'startAt', 'durationMin', 'cleanupMin', 'memo'] as const;
/** 미리 보기에 보내는 칸(시간·담당자 — 서버가 경고를 다시 판정하는 칸). */
const TIMING_KEYS = ['staffId', 'startAt', 'durationMin', 'cleanupMin'] as const;
type EditKey = (typeof EDIT_KEYS)[number];

function AppointmentForm({
  start,
  staff: allStaff,
  onDirty,
  onFieldFocus,
  busy,
  saving,
  setSaving,
  businessHours,
  onSaved,
}: {
  start: EntryStart;
  staff: Staff[];
  onDirty: (dirty: boolean) => void;
  onFieldFocus: FocusEventHandler<HTMLDivElement>;
  busy: boolean;
  saving: { readonly current: boolean };
  setSaving: (busy: boolean) => void;
  businessHours: CalendarData['businessHours'];
  onSaved: (date: string, saved?: SaveNotice) => void;
}) {
  const api = useCalendarApi();
  const customers = useCustomerApi();
  const phone = useIsPhone();
  const popoverContainer = useRef<HTMLDivElement>(null);
  // 새 예약에는 사용 중인 담당자만(설계 04 D3·06 ⑤). 1명이면 자동, 0명이면 저장할 수 없다.
  // 바꾸기에서는 이 예약의 기존 담당자가 숨김이어도 그대로 둘 수 있다(06 ⑤).
  const [base, setBase] = useState<CalendarAppointment | null>(null);
  const staff = allStaff.filter((s) => s.active !== false || s.id === base?.staffId);
  const { state: menuState, reload: reloadMenus } = useLoad(useCallback(() => api.menus(), [api]));
  const menus = menuState.status === 'ok' ? menuState.data : [];
  // 24시간 되돌리기 기한(D-148 안내용). 못 읽으면 안내만 없다 — 저장은 막지 않는다.
  const { state: revertState } = useLoad(useCallback(
    async () => (start.editId && api.revertibleUntil ? api.revertibleUntil(start.editId) : null), [api, start.editId]));
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Picked | null>(start.customer ?? null);
  const searchTerm = picked ? '' : query.trim();
  const searching = searchTerm.length >= MIN_QUERY;
  const { state: searchState, reload: retrySearch } = useLoad(useCallback(async () => searching
    ? { query: searchTerm, candidates: await customers.list(searchTerm, { limit: 5 }) }
    : null, [customers, searchTerm, searching]));
  const candidates = searchState.status === 'ok' && searchState.data?.query === searchTerm ? searchState.data.candidates : null;
  /** 새 고객 등록 전 같은 이름 후보 — 고르거나 "새 고객이 맞아요"로 확인한다(06 ③). */
  const [sameName, setSameName] = useState<Candidate[] | null>(null);
  const [menuId, setMenuId] = useState<string>('');
  /** 이 편집에서 메뉴를 한 번이라도 골랐는가 — 원래 메뉴로 돌아와도 다른 메뉴가 넣은 시간은 남을 수 있다(D-148 안내). */
  const [menuPicked, setMenuPicked] = useState(false);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time ?? '');
  const [duration, setDuration] = useState(DEFAULT_DURATION);
  const [cleanup, setCleanup] = useState(DEFAULT_CLEANUP);
  const { state: rules, reload: reloadRules } = useLoad(useCallback(() => api.appointmentRules(), [api]));
  const rulesReady = rules.status === 'ok';
  const lane = start.staffId && staff.some((s) => s.id === start.staffId) ? start.staffId : '';
  // ASSUMPTION: 담당자를 안 고르면 미지정으로 둔다(담당자 필수가 꺼진 매장). 담당자 1명이면 그 사람(F1-4).
  const [staffId, setStaffId] = useState<string>(staff.length === 1 ? staff[0]!.id : lane);
  // 날짜·시각·담당자를 손으로 바꿨는가 — 패널이 열린 채 다른 빈 칸을 누르면 덮어쓰기 전에 묻는다(#69 리뷰).
  const [startEdited, setStartEdited] = useState(false);
  const [pendingStart, setPendingStart] = useState<EntryStart | null>(null);
  const shownStart = useRef(start);
  const applyStart = (s: EntryStart) => {
    setDate(s.date);
    setTime(s.time ?? '');
    if (s.staffId && staff.some((x) => x.id === s.staffId)) setStaffId(s.staffId);
    setStartEdited(false);
    setPendingStart(null);
  };
  useEffect(() => {
    // 웹 패널은 모달이 아니라 열린 채 다른 칸을 누를 수 있다: 새 칸의 날짜·시각·담당자로 바꾼다(손으로 바꿨으면 먼저 묻기).
    if (start === shownStart.current) return;
    shownStart.current = start;
    if (startEdited) setPendingStart(start);
    else applyStart(start);
  }, [start]);
  useEffect(() => {
    // 캘린더를 불러오는 중에 열면 담당자가 아직 없다 — 도착한 담당자가 1명이면 그 사람으로(F1-4, #69 리뷰).
    if (staffId === '' && staff.length === 1) setStaffId(staff[0]!.id);
  }, [staff, staffId]);
  /** 미지정을 고를 수 있나: 설정이 꺼졌거나, 이미 미지정인 예약을 고치는 중(설계 12 D3 — 메모 수정은 된다). */
  const editingUnassigned = base?.staffId === null;
  const unassignedOk = rules.status === 'ok' && (!rules.data.requireStaffSelection || editingUnassigned);
  const showStaffPicker = staff.length > 1 || (staff.length === 1 && editingUnassigned);
  // 안 골랐으면('') 미지정을 고를 수 있을 때 미지정, 아니면 아직 안 고름(저장 못 함). 설정이 나중에 켜지면 미지정을 풀어 준다.
  const chosen = staffId === UNASSIGNED && !unassignedOk ? '' : staffId;
  const staffChoice = chosen === '' && unassignedOk && staff.length !== 1 ? UNASSIGNED : chosen;
  const staffValue: string | null | undefined = staffChoice === UNASSIGNED ? null : staffChoice === '' ? undefined : staffChoice;
  const [memo, setMemo] = useState('');
  /** 새 손님(이름만 적음)의 전화번호(선택, AC-M6-15·D-114). 비우면 번호 없는 고객으로 등록한다. */
  const [newPhone, setNewPhone] = useState('');
  /** 확정 문자 스위치(M7-F2): 새 예약은 등록 확정 문자(D-34 기본 켬), 바꾸기는 시작 시각을 옮길 때 변경 문자(D-79). */
  const [sendChoice, setSendConfirmation] = useState<boolean | null>(null);
  // 예약장 옮기는 중이면 새 예약은 꺼진 채 연다(D-173). 규칙을 읽기 전에는 저장할 수 없다(ready).
  const ledgerMoving = start.editId === undefined && rules.status === 'ok' && !!rules.data.ledgerMoveUntil && Date.parse(rules.data.ledgerMoveUntil) > Date.now();
  const sendConfirmation = sendChoice ?? !ledgerMoving;
  const [error, setError] = useState<string | null>(null);
  // 고객·예약은 서로 다른 키. 응답을 못 받으면 같은 내용·같은 키로 다시(설계 05 D5·06 D2).
  const customerKey = useRetryKey();
  const appointmentKey = useRetryKey();
  /** 결과를 모르는 예약 요청(응답 유실). 다음 저장은 새 검사 없이 이것부터 같은 키로 다시 보낸다(설계 05 D5). */
  const unsettled = useRef<{ input: NewAppointment; key: string } | null>(null);
  /** 이 화면에서 새로 등록한 고객인가 — 예약이 안 되면 "고객은 등록됐어요"를 붙인다. */
  const createdCustomer = useRef(false);
  /** 바꾸기: 최신 상세 불러오기 상태와, 결과를 모르는 바꾸기 요청. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  const unsettledEdit = useRef<{ change: AppointmentChange; key: string } | null>(null);
  /** 바꾸기에서 고객 칸을 건드렸는가 — 안 건드렸으면 고객은 그대로(숨긴 고객이어도 유지, 06 ③). */
  const customerTouched = useRef(false);
  /** 바꾸기에서 원장이 손댄 칸. 충돌 뒤 최신 값을 불러오면 손대지 않은 칸은 최신 값으로 맞춘다 — 다른 곳의 변경을 덮지 않게(#77 리뷰). */
  const edited = useRef(new Set<EditKey>());
  const mark = (...keys: EditKey[]) => {
    for (const k of keys) edited.current.add(k);
  };
  /** 최신 상세로 칸을 채운다. only가 있으면 그 칸만. */
  const fill = (a: CalendarAppointment, only?: (k: EditKey) => boolean) => {
    const want = (k: EditKey) => !only || only(k);
    if (want('customerId')) setPicked({ id: a.customerId ?? null, name: a.customerName, phone: a.customerPhone ?? null });
    if (want('menuId')) setMenuId(a.menuId ?? '');
    if (want('startAt')) {
      setDate(shopDate(Date.parse(a.startAt)));
      setTime(shopTime(a.startAt));
    }
    if (want('durationMin')) setDuration(a.durationMin);
    if (want('cleanupMin')) setCleanup(a.cleanupMin);
    if (want('staffId')) setStaffId(a.staffId ?? UNASSIGNED);
    if (want('memo')) setMemo(a.memo ?? '');
  };
  const loadLatest = async (fillDraft: boolean) => {
    if (!start.editId) return;
    setLoadFailed(false);
    try {
      const a = await api.appointment(start.editId);
      if (!a) return setError('예약을 찾을 수 없어요. 캘린더를 다시 불러와 주세요.');
      setBase(a);
      if (fillDraft) fill(a);
      else fill(a, (k) => !edited.current.has(k));
    } catch {
      setLoadFailed(true);
    }
  };
  useEffect(() => {
    void loadLatest(true);
    // 편집을 열 때 한 번만 읽는다(최신 version) — 충돌 뒤에는 "최신 값 불러오기"로 다시 읽는다.
  }, []);
  const touched = <T,>(setter: (v: T) => void) => (v: T) => {
    onDirty(true);
    setError(null);
    setter(v);
  };

  const startAt = date && time ? shopIso(date, time) : null;
  const staffName = staff.find((s) => s.id === staffValue)?.name ?? null;
  const editing = start.editId !== undefined;
  const ready = rulesReady && picked !== null && staffValue !== undefined && startAt !== null && sameName === null && (!editing || base !== null);

  // ── 경고 미리 보기(설계 12 D4·§5-1): 저장과 같은 서버 판정, 읽기 전용 ──
  /** 미리 보기 요청. 새 예약은 고객과 상관없이 보낸다 — 등록 고객이면 customerId도 싣는다(새 고객·미선택은 생략). */
  const previewRequest = useMemo((): WarningPreview | null => {
    if (!rulesReady || !startAt || staffValue === undefined) return null;
    const draft = { staffId: staffValue, startAt, durationMin: duration, cleanupMin: cleanup };
    if (!editing) return picked?.id ? { customerId: picked.id, ...draft } : draft;
    if (!base) return null;
    const changed = TIMING_KEYS.filter((k) => (k === 'startAt' ? Date.parse(startAt) !== Date.parse(base.startAt) : draft[k] !== base[k]));
    // 시간·담당자를 안 바꿨으면 서버도 다시 판정하지 않는다(경고 없음).
    if (changed.length === 0) return null;
    return { appointmentId: base.id, version: base.version ?? 1, ...Object.fromEntries(changed.map((k) => [k, draft[k]])) };
  }, [rulesReady, startAt, staffValue, duration, cleanup, editing, picked?.id, base]);
  const previewKey = previewRequest ? JSON.stringify(previewRequest) : null;
  const [preview, setPreview] = useState<{ key: string; warnings: BookingWarning[] } | null>(null);
  useEffect(() => {
    if (!previewRequest || !previewKey) return setPreview(null);
    let alive = true;
    const t = setTimeout(() => {
      api.previewWarnings(previewRequest).then(
        (warnings) => alive && setPreview({ key: previewKey, warnings }),
        // 미리 보기를 못 받아도 저장은 된다 — 저장 응답의 경고로 알린다.
        () => alive && setPreview(null),
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [api, previewKey]);
  /** 지금 입력에 맞는 미리 보기 경고(입력이 바뀌었는데 아직 새 결과가 없으면 빈 목록). */
  const shownWarnings = preview && preview.key === previewKey ? preview.warnings : [];
  // 경고 문구에 겹친 예약 이름·차단 메모를 넣으려고 그 날 앞뒤 캘린더를 읽는다.
  const [around, setAround] = useState<CalendarData | null>(null);
  const day = startAt ? shopDate(Date.parse(startAt)) : null;
  const warned = shownWarnings.length > 0;
  useEffect(() => {
    if (!day || !warned) return;
    let alive = true;
    api.range(addDays(day, -1), addDays(day, 1)).then(
      (d) => alive && setAround(d),
      () => alive && setAround(null),
    );
    return () => {
      alive = false;
    };
  }, [api, day, warned]);
  /** 저장 성공 → 미리 보기에 없던 경고만 골라 알린다. 순서만 다르면 새 경고가 아니다. 확정(변경) 문자 결과도 한 줄. */
  const finish = (saved: SavedAppointment) => onSaved(shopDate(Date.parse(saved.startAt)), {
    appointmentId: saved.id,
    fresh: newWarnings(shownWarnings, saved.warnings),
    sms: confirmationSmsText(saved.confirmationSms, editing ? 'change' : 'booking'),
  });
  /** 새 손님 번호 칸 확인. 비우면 null(번호 없이 등록), 형식이 틀리면 undefined. */
  const typedPhone = newPhone.trim() === '' ? null : (() => {
    const r = normalizePhone(newPhone);
    return r.ok ? r.phone : undefined;
  })();
  /** 바꾸기: 예정 예약의 시작 시각을 옮기는가 — 이때만 변경 문자를 고른다(D-79). */
  const startMoved = editing && base !== null && base.status === 'scheduled' && startAt !== null
    && Date.parse(startAt) !== Date.parse(base.startAt);
  /** 스위치를 보이는가: 새 예약은 늘, 바꾸기는 시작 시각을 옮길 때만. */
  const showSmsSwitch = !editing || startMoved;
  /**
   * 문자를 받을 번호가 없어 보이는가(안내만 — 서버가 다시 판정한다). 바꾸기에서 고객을 그대로 두면 상세에 번호가 없어 모른다.
   * 새 손님은 번호 칸이 비었을 때(형식 오류는 칸 아래에 따로 알린다).
   */
  const smsPhoneMissing = picked !== null && (picked.id
    ? (!editing || customerTouched.current) && !picked.phone
    : typedPhone === null);

  const pickMenu = (id: string) => {
    touched(setMenuId)(id);
    setMenuPicked(true);
    mark('menuId');
    const m = menus.find((x) => x.id === id);
    // 메뉴에 정해 둔 값만 덮어쓴다(06 D3).
    if (m?.durationMin != null) {
      setDuration(m.durationMin);
      mark('durationMin');
    }
    if (m?.cleanupMin != null) {
      setCleanup(m.cleanupMin);
      mark('cleanupMin');
    }
  };

  /** 새 고객 등록. 성공하면 고른 고객에 id를 넣어 둔다 — 예약이 실패해 다시 저장해도 고객을 또 만들지 않는다. */
  const ensureCustomer = async (who: Picked): Promise<Picked | null> => {
    if (who.id) return who;
    if (typedPhone === undefined) {
      setError('전화번호 형식을 확인해 주세요. 모르면 비워 두셔도 돼요.');
      return null;
    }
    const input = { name: who.name, phone: typedPhone, memo: null };
    try {
      const created = await customers.create(input, { idempotencyKey: customerKey.keyFor(JSON.stringify(input)) });
      customerKey.settle();
      createdCustomer.current = true;
      const saved = { id: created.id, name: created.name, phone: created.phone };
      setPicked(saved);
      return saved;
    } catch (err) {
      if (err instanceof NetworkError) setError(NETWORK_TEXT);
      else {
        customerKey.settle();
        setError(err instanceof CustomerPhoneInUseError ? '이미 등록된 번호예요. 이름으로 검색해 그 고객을 골라 주세요.'
          : err instanceof CustomerValidationError ? '고객 이름과 전화번호를 확인해 주세요.' : '고객을 등록하지 못했어요. 다시 시도해 주세요.');
      }
      return null;
    }
  };

  /** W2 바꾸기 저장(설계 06 ①·D4, 04 Q1·D2): 읽은 version과 바뀐 칸만 PATCH. */
  const saveEdit = async (confirmedNew: boolean) => {
    if (!base || !picked || !startAt) return;
    setConflict(false);
    // 결과를 모르는 바꾸기가 있으면 같은 요청·같은 키부터 다시 보낸다(설계 05 D5).
    if (unsettledEdit.current) {
      const { change, key } = unsettledEdit.current;
      const again = await api.updateAppointment(base.id, change, { idempotencyKey: key });
      if (again.ok) return finish(again.value);
      if (again.reason === 'NETWORK') return setError(EDIT_UNKNOWN_TEXT);
      unsettledEdit.current = null;
      appointmentKey.settle();
      if (again.reason === 'VERSION_CONFLICT') {
        setConflict(true);
        return setError(EDIT_CONFLICT_TEXT);
      }
    }
    if (!picked.id && !confirmedNew) {
      const r = await customers.checkSameName({ name: picked.name, phone: typedPhone ?? null });
      if (r.needsReview) return setSameName(r.candidates);
    }
    setSameName(null);
    const customer = customerTouched.current ? await ensureCustomer(picked) : { ...picked, id: base.customerId ?? null };
    if (customerTouched.current && !customer?.id) return;
    const menu = menus.find((m) => m.id === menuId);
    const draft = {
      customerId: customer!.id ?? undefined,
      menuId: menuId === '' ? null : menuId,
      staffId: staffValue ?? null,
      startAt,
      durationMin: duration,
      cleanupMin: cleanup,
      memo: memo.trim() || null,
    };
    const fields = EDIT_KEYS.filter((k) =>
      k === 'startAt' ? Date.parse(draft.startAt) !== Date.parse(base.startAt) : (draft[k] ?? null) !== (base[k] ?? null),
    );
    if (fields.length === 0) return onSaved(shopDate(Date.parse(base.startAt)));
    const has = (k: (typeof EDIT_KEYS)[number]) => fields.includes(k);
    const change: AppointmentChange = { version: base.version ?? 1 };
    for (const k of fields) Object.assign(change, { [k]: draft[k] });
    // 가짜 저장소의 카드 이름(실제 API는 보내지 않는다).
    if (has('customerId')) Object.assign(change, { customerName: customer!.name, customerPhone: customer!.phone });
    if (has('menuId')) change.menuName = menu?.name ?? null;
    if (startMoved) change.sendConfirmation = sendConfirmation;
    const key = appointmentKey.keyFor(JSON.stringify([base.id, change]));
    const r = await api.updateAppointment(base.id, change, { idempotencyKey: key });
    if (r.ok) {
      appointmentKey.settle();
      return finish(r.value);
    }
    if (r.reason === 'NETWORK') {
      unsettledEdit.current = { change, key };
      return setError(EDIT_UNKNOWN_TEXT);
    }
    appointmentKey.settle();
    if (r.reason === 'VERSION_CONFLICT') {
      setConflict(true);
      return setError(EDIT_CONFLICT_TEXT);
    }
    setError(rejectText(r.reason));
  };

  const save = async (confirmedNew = false) => {
    if (saving.current || !rulesReady || !picked || staffValue === undefined || !startAt) return;
    if (editing) {
      setSaving(true);
      setError(null);
      try {
        await saveEdit(confirmedNew);
      } catch (err) {
        setError(err instanceof NetworkError ? NETWORK_TEXT : '저장하지 못했어요. 다시 시도해 주세요.');
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    setError(null);
    const customerNote = () => (createdCustomer.current ? '고객은 등록됐어요. ' : '');
    try {
      // 결과를 모르는 예약이 있으면 먼저 같은 요청·같은 키로 확인한다. 이미 저장됐다면 서버가 처음 응답을 돌려준다 —
      // 새로 검사하면 방금 저장된 자기 예약과 겹친다고 거부될 수 있다(#74 리뷰).
      if (unsettled.current) {
        const { input, key } = unsettled.current;
        const again = await api.createAppointment(input, { idempotencyKey: key });
        if (again.ok) {
          unsettled.current = null;
          appointmentKey.settle();
          return finish(again.value);
        }
        if (again.reason === 'NETWORK') return setError(`${customerNote()}${APPOINTMENT_UNKNOWN_TEXT}`);
        // 처음 요청이 확실히 거절됐다 — 저장되지 않았으니 지금 입력으로 새로 저장한다.
        unsettled.current = null;
        appointmentKey.settle();
      }
      // 0) 새 고객이면 같은 이름 고객이 있는지 먼저 묻는다(읽기 — 키 없음).
      if (!picked.id && !confirmedNew) {
        const r = await customers.checkSameName({ name: picked.name, phone: typedPhone ?? null });
        if (r.needsReview) return setSameName(r.candidates);
      }
      setSameName(null);
      // 1) 겹침·영업시간은 거부하지 않는다(rev.3.1) — 경고는 미리 보기와 저장 응답으로.
      // 2) 고객 → 예약 순서로 따로 저장(06 D2).
      const wasNew = !picked.id;
      const customer = await ensureCustomer(picked);
      if (!customer?.id) return;
      const menu = menus.find((m) => m.id === menuId);
      const input: NewAppointment = {
        customerId: customer.id,
        customerName: customer.name,
        customerPhone: customer.phone,
        menuId: menuId || null,
        menuName: menu?.name ?? null,
        staffId: staffValue,
        startAt,
        durationMin: duration,
        cleanupMin: cleanup,
        memo: memo.trim() || null,
        sendConfirmation,
      };
      const key = appointmentKey.keyFor(JSON.stringify(input));
      const r = await api.createAppointment(input, { idempotencyKey: key });
      if (r.ok) {
        appointmentKey.settle();
        return finish(r.value);
      }
      if (r.reason === 'NETWORK') {
        unsettled.current = { input, key };
        return setError(`${customerNote()}${APPOINTMENT_UNKNOWN_TEXT}`);
      }
      appointmentKey.settle();
      const why = rejectText(r.reason);
      setError(wasNew || createdCustomer.current ? `${CUSTOMER_SAVED_TEXT} ${why}` : why);
    } catch (err) {
      setError(err instanceof NetworkError ? NETWORK_TEXT : '저장하지 못했어요. 다시 시도해 주세요.');
    } finally {
      setSaving(false);
    }
  };

  const appointmentStarts = appointmentStartTimes(date, businessHours);
  return (
    <>
      <ResponsiveSidePanel.Body onFocusCapture={onFieldFocus} className={cn(sheetBodyClass(phone), 'gap-2')} style={{ maskImage: 'none' }}>
        {editing && !base && !loadFailed && <LoadingState shape="line" label="예약을 불러오는 중…" />}
        {editing && !base && loadFailed && (
          <p role="status" className="text-[15px] text-ink-soft">
            예약을 불러오지 못했어요.{' '}
            <button type="button" className="font-bold underline" onClick={() => loadLatest(true)}>
              다시 불러오기
            </button>
          </p>
        )}
        {editing && base && conflict && !error && (
          <p role="status" className="rounded-xl bg-neutral-weak p-3 text-sm">
            최신 값: {shortDate(shopDate(Date.parse(base.startAt)))} {shopTime(base.startAt)} · 시술 {base.durationMin}분 · 정리 {base.cleanupMin}분
            {base.menuName ? ` · ${base.menuName}` : ''} — 입력은 그대로 두었어요. 확인한 뒤 다시 저장해 주세요.
          </p>
        )}
        <div className="relative">
          <Field.Root>
            <Field.Header>
              <Field.Label>고객</Field.Label>
            </Field.Header>
            <TextField.Root size="large">
              <TextField.PrefixIcon svg={<Search />} />
              <TextField.Input
                value={picked ? picked.name : query}
                placeholder="이름 두 글자"
                autoComplete="off"
                onChange={(e) => {
                  onDirty(true);
                  customerTouched.current = true;
                  mark('customerId');
                  setError(null);
                  setSameName(null);
                  setPicked(null);
                  // 고객을 다시 고르면 앞 손님에게 적은 번호를 지운다 — 다른 새 손님이 그 번호로 등록되지 않게(#276 리뷰).
                  setNewPhone('');
                  setQuery(e.target.value);
                }}
              />
            </TextField.Root>
          </Field.Root>
          {searching && !candidates && (
            <BookingReadStatus label="고객 검색" status={searchState.status === 'error' ? 'error' : 'loading'} retry={retrySearch} />
          )}
          {searching && candidates && (
            <ul role="listbox" aria-label="고객 후보" className="mt-1 overflow-hidden rounded-xl border border-line bg-floating">
              {candidates.map((c) => (
                <li key={c.id} role="option" aria-selected={false}>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[15px]"
                    onClick={() => setPicked({ id: c.id, name: c.name, phone: c.phone })}
                  >
                    <b>{c.name}</b>
                    {/* 같은 이름이면 전화 뒤 4자리로 구별(W3) */}
                    <span className="text-sm text-ink-soft tabular-nums">{c.phone ? `···${c.phone.slice(-4)}` : '전화 없음'}</span>
                  </button>
                </li>
              ))}
              {/* 새 고객 제안은 결과가 없을 때만(06 ③) */}
              {candidates.length === 0 && (
                <li role="option" aria-selected={false}>
                  <button
                    type="button"
                    className="w-full px-3.5 py-2.5 text-left text-[15px] font-bold text-brand-text"
                    onClick={() => setPicked({ id: null, name: query.trim(), phone: null })}
                  >
                    "{query.trim()}" 새 고객으로 넣기
                  </button>
                </li>
              )}
            </ul>
          )}
          {sameName && picked && (
            <div role="group" aria-label="같은 이름 고객" className="mt-2 grid gap-2 rounded-xl border border-line p-3 text-[15px]">
              <p className="font-bold">같은 이름의 고객이 있어요. 이분인가요?</p>
              {sameName.map((c) =>
                // 실제 API는 숨긴 고객도 후보에 넣는다(active=false, #42) — 새 예약에는 고를 수 없다(04 D3).
                (c as Candidate & { active?: boolean }).active === false ? (
                  <p key={c.customerId} className="text-ink-soft">
                    {c.name} {c.phone ? `···${c.phone.slice(-4)}` : '전화 없음'} — 숨긴 고객이라 고를 수 없어요
                  </p>
                ) : (
                  <button
                    key={c.customerId}
                    type="button"
                    className="flex justify-between rounded-lg px-2 py-1.5 text-left hover:bg-brand-weak"
                    onClick={() => {
                      setSameName(null);
                      setPicked({ id: c.customerId, name: c.name, phone: c.phone });
                    }}
                  >
                    <b>{c.name}</b>
                    <span className="text-sm text-ink-soft tabular-nums">{c.phone ? `···${c.phone.slice(-4)}` : '전화 없음'}</span>
                  </button>
                ),
              )}
              <ActionButton variant="neutralWeak" size="medium" loading={busy} onClick={() => save(true)}>
                새 고객이 맞아요, 저장
              </ActionButton>
            </div>
          )}
        </div>
        {/* 새 손님을 이름만 적었을 때 번호도 넣을 수 있다(선택, AC-M6-15). 비우면 번호 없는 고객 — 문자만 건너뛴다(D-114). */}
        {picked && !picked.id && (
          <Field.Root>
            <Field.Header>
              <Field.Label>
                전화번호 <Field.IndicatorText>(선택)</Field.IndicatorText>
              </Field.Label>
            </Field.Header>
            <TextField.Root size="large">
              <TextField.Input
                value={newPhone}
                inputMode="tel"
                autoComplete="off"
                placeholder="010-0000-0000"
                onChange={(e) => {
                  touched(setNewPhone)(e.target.value);
                  setSameName(null);
                }}
              />
            </TextField.Root>
            {typedPhone === undefined && <p className="pl-0.5 text-sm text-critical-text">전화번호 형식을 확인해 주세요. 모르면 비워 두셔도 돼요.</p>}
          </Field.Root>
        )}

        {menuState.status !== 'ok' && <BookingReadStatus label="메뉴" status={menuState.status} retry={reloadMenus} />}
        {base?.menuId && base.menuId === menuId && base.menuName && !menus.some((m) => m.id === menuId) && (
          <p className="text-sm text-ink-soft">현재 예약 메뉴: {base.menuName}</p>
        )}
        {menus.length > 0 && (
          <div className="grid gap-2">
            <span className="pl-0.5 text-sm font-medium" id="menu-label">
              메뉴
            </span>
            <Chip.RadioRoot aria-labelledby="menu-label" value={menuId} onValueChange={pickMenu} className="flex flex-wrap gap-2">
              {menus.map((m) => (
                <Chip.RadioItem key={m.id} value={m.id} variant="outlineStrong" size="medium">
                  <RadioGroupItemHiddenInput />
                  <Chip.Label>{m.name}</Chip.Label>
                </Chip.RadioItem>
              ))}
            </Chip.RadioRoot>
          </div>
        )}

        {/* 되돌릴 수 있는 예약의 메뉴를 고른 뒤 시술·정리 시간이 저장된 값과 다르면 알린다(D-148). 시간이 그대로면 되돌리기도 그대로다.
            메뉴 id가 아니라 시간을 본다 — 기본값이 비어 있는 원래 메뉴로 돌아와도 다른 메뉴가 넣은 시간은 남는다. */}
        {base && revertState.status === 'ok' && revertState.data !== null && Date.parse(revertState.data) > Date.now()
          && menuPicked && (duration !== base.durationMin || cleanup !== base.cleanupMin) && (
          <p role="status" className="text-sm text-ink-soft">시술 시간도 바뀌어 되돌리기가 막혀요</p>
        )}

        {pendingStart && (
          // 새로 누른 칸으로 바꿀지 묻기(손으로 바꾼 날짜·시각·담당자를 그냥 덮어쓰지 않게)
          <div role="status" className="grid gap-2 rounded-xl bg-neutral-weak p-3 text-sm">
            <p>
              새로 누른 칸({shortDate(pendingStart.date)} {pendingStart.time}
              {pendingStart.staffId && staff.length > 1 ? ` · ${staff.find((x) => x.id === pendingStart.staffId)?.name ?? ''}` : ''})으로
              바꿀까요? 고른 날짜·시각·담당자가 바뀌어요.
            </p>
            <div className="flex gap-2">
              <ActionButton variant="neutralSolid" size="small" onClick={() => applyStart(pendingStart)}>
                바꾸기
              </ActionButton>
              <ActionButton variant="neutralWeak" size="small" onClick={() => setPendingStart(null)}>
                그대로 두기
              </ActionButton>
            </div>
          </div>
        )}
        {/* 날짜는 달력에서, 시작 시각은 영업시간 안과 밖을 나눠 고른다. */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="grid min-w-0 gap-1.5">
            <label htmlFor="entry-date" className="text-sm font-bold text-ink">
              날짜
            </label>
            <DateField
              id="entry-date"
              // PC에서는 화면에 바로 띄운다(차단 폼과 같다) — 창 안에 두면 위로 열릴 때 달 이름이 앱 머리띠에 가린다(리허설 F2).
              popoverContainer={phone ? popoverContainer : undefined}
              value={date}
              onChange={(d) => {
                touched(setDate)(d);
                mark('startAt');
                setStartEdited(true);
              }}
            />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <label htmlFor="entry-time" className="text-sm font-bold text-ink">
              시작
            </label>
            <AppointmentTimeField
              id="entry-time"
              value={time}
              options={appointmentStarts.all}
              inside={appointmentStarts.inside}
              popoverContainer={popoverContainer}
              onChange={(t) => {
                touched(setTime)(t);
                mark('startAt');
                setStartEdited(true);
              }}
              phone={phone}
            />
          </div>
        </div>

        {/* 시술 5~600분, 정리 0~180분(rev.3.1, DB CHECK와 같음) */}
        <div className="grid grid-cols-2 gap-2.5">
          <Stepper
            label="시술 시간"
            value={duration}
            step={10}
            min={10}
            max={600}
            onChange={(v) => {
              touched(setDuration)(v);
              mark('durationMin');
            }}
          />
          <Stepper
            label="정리 시간"
            value={cleanup}
            step={5}
            min={0}
            max={180}
            onChange={(v) => {
              touched(setCleanup)(v);
              mark('cleanupMin');
            }}
          />
        </div>

        {staff.length === 0 && !unassignedOk && (
          <Callout.Root tone="warning">
            <Callout.Content>
              <Callout.Description>담당자를 골라야 하는데 담당자가 없어요. 설정에서 담당자를 먼저 넣어 주세요.</Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
        {rules.status !== 'ok' && <BookingReadStatus label="담당자 규칙" status={rules.status} retry={reloadRules} />}
        {showStaffPicker && (
          <div className="grid gap-2">
            <span className="pl-0.5 text-sm font-medium" id="staff-label">
              담당자
            </span>
            <Chip.RadioRoot
              aria-labelledby="staff-label"
              value={staffChoice}
              onValueChange={(id) => {
                touched(setStaffId)(id);
                mark('staffId');
                setStartEdited(true);
              }}
              className="flex flex-wrap gap-2"
            >
              {staff.map((s) => (
                <Chip.RadioItem key={s.id} value={s.id} variant="outlineStrong" size="medium">
                  <RadioGroupItemHiddenInput />
                  <Chip.Label>{s.name}</Chip.Label>
                </Chip.RadioItem>
              ))}
              {unassignedOk && (
                <Chip.RadioItem value={UNASSIGNED} variant="outlineStrong" size="medium">
                  <RadioGroupItemHiddenInput />
                  <Chip.Label>미지정</Chip.Label>
                </Chip.RadioItem>
              )}
            </Chip.RadioRoot>
            {rulesReady && !unassignedOk && staffValue === undefined && <p className="pl-0.5 text-sm text-ink-soft">이 매장은 담당자를 꼭 골라야 해요.</p>}
          </div>
        )}

        <Field.Root>
          <Field.Header>
            <Field.Label>
              메모 <Field.IndicatorText>(선택)</Field.IndicatorText>
            </Field.Label>
          </Field.Header>
          <TextField.Root size="large">
            <TextField.Textarea
              autoresize
              className="min-h-12 scroll-mb-2"
              value={memo}
              onChange={(e) => {
                touched(setMemo)(e.target.value);
                mark('memo');
              }}
            />
          </TextField.Root>
        </Field.Root>

        {/* 확정 문자 스위치(M7-F2, D-34 기본 켬). 바꾸기는 시작 시각을 옮길 때만 변경 문자를 고른다(D-79).
            번호가 없어 보이면 안내만 하고 그대로 둔다 — 보낼지는 서버가 번호·수신 거부·밤 규칙으로 다시 판정한다. */}
        {showSmsSwitch && picked && (
          <div className="grid gap-1">
            <Switch.Root
              checked={sendConfirmation}
              onCheckedChange={(on) => touched(setSendConfirmation)(on)}
              size="32"
              className="flex items-center justify-between"
            >
              <Switch.Label className="text-base">{editing ? '변경 문자 보내기' : '확정 문자 보내기'}</Switch.Label>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <Switch.HiddenInput />
            </Switch.Root>
            {sendConfirmation && smsPhoneMissing && <p className="pl-0.5 text-sm text-ink-soft">번호가 없어 문자는 건너뛰어요.</p>}
          </div>
        )}

        {/* 경고 4종(설계 12 §5-1): 막지 않는다 — 확인 창 없이 아래 저장 버튼으로 그대로 저장. */}
        {startAt && shownWarnings.length > 0 && (
          <Callout.Root tone="critical" aria-label="저장 전 확인">
            <Callout.Content>
              <Callout.Title>확인해 주세요 · 그대로 저장할 수 있어요</Callout.Title>
              <Callout.Description>
                <ul className="m-0 grid gap-0.5 p-0">
                  {shownWarnings.map((w) => (
                    <li key={w.code} data-warning={w.code} className="list-none">
                      {warningText(w, { data: around ?? { appointments: [], blocks: [], businessHours }, startAt })}
                    </li>
                  ))}
                </ul>
              </Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
        {error && (
          <Callout.Root tone="critical" role="alert">
            <Callout.Content>
              <Callout.Title>저장하지 못했어요</Callout.Title>
              <Callout.Description>
                {error}
                {conflict && (
                  <button
                    type="button"
                    className="ml-1 font-bold underline"
                    onClick={async () => {
                      await loadLatest(false);
                      setError(null);
                    }}
                  >
                    최신 값 불러오기
                  </button>
                )}
              </Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
      </ResponsiveSidePanel.Body>
      <ResponsiveSidePanel.Footer className={sheetFootClass(phone)}>
        {/* 점유 미리보기(결정 R33) — 스크롤에 묻히지 않게 저장 버튼 바로 위에 고정(QA-09) */}
        {startAt && staffValue !== undefined && (
          <p aria-live="polite" className="flex w-full items-start gap-2 rounded-xl bg-brand-weak px-3 py-2.5 text-[15px] text-cal-appt-text">
            <CalendarDays aria-hidden size={20} className="mt-px flex-none" />
            {occupancyText(startAt, duration, cleanup, staffName)}
          </p>
        )}
        <ActionButton variant="brandSolid" size="large" flexGrow={1} disabled={!ready} loading={busy} onClick={() => save()}>
          저장
        </ActionButton>
      </ResponsiveSidePanel.Footer>
      {/* 팝업은 시트 안에 두고 폼 스크롤 영역 밖에 렌더링한다. */}
      <div ref={popoverContainer} />
    </>
  );
}

function BookingReadStatus({ label, status, retry }: { label: string; status: 'loading' | 'error'; retry: () => void }) {
  if (status === 'loading') return <LoadingState shape="line" label={`${label} 정보를 불러오는 중…`} />;
  return (
    <p role="status" className="text-sm text-ink-soft">
      {`${label} 정보를 불러오지 못했어요. `}
      <button type="button" className="underline" onClick={retry}>{label} 다시 불러오기</button>
    </p>
  );
}

/** 분 −/+ (디자인 .stepper: 48px 높이, 12px 모서리, 가는 테두리). */
function Stepper({
  label,
  value,
  step,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  step: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      <span className="pl-0.5 text-sm font-medium">{label}</span>
      <span role="group" aria-label={label} className="flex h-12 items-center justify-between rounded-xl shadow-[inset_0_0_0_1px_var(--line)]">
        <button
          type="button"
          aria-label={`${step}분 줄이기`}
          disabled={value <= min}
          onClick={() => onChange(Math.max(min, value - step))}
          className="grid h-12 w-11 place-items-center disabled:text-ink-disabled"
        >
          <Minus aria-hidden size={20} />
        </button>
        <span aria-live="polite" className="min-w-0 whitespace-nowrap text-center font-bold tabular-nums">
          {value}분
        </span>
        <button
          type="button"
          aria-label={`${step}분 늘리기`}
          disabled={value >= max}
          onClick={() => onChange(Math.min(max, value + step))}
          className="grid h-12 w-11 place-items-center"
        >
          <Plus aria-hidden size={20} />
        </button>
      </span>
    </div>
  );
}

// ── W4 관리 불가 시간 ─────────────────────────────────────────

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
function blockTimeChoices(date: string, hours: CalendarData['businessHours']) {
  const windows = businessWindowsForDate(date, hours);
  const starts = windows.length ? startTimes(date, hours) : [];
  const ends = [...new Set([...starts, ...windows.map(({ close }) => close)])].sort();
  return { starts, ends };
}

function fitBlockTimes(choices: ReturnType<typeof blockTimeChoices>, from: string, to: string, duration: number) {
  const start = choices.starts.filter((time) => time <= from).at(-1) ?? choices.starts[0] ?? '';
  const ends = start ? choices.ends.filter((time) => time > start) : [];
  const limit = toMinutes(start) + duration;
  const end = ends.includes(to) ? to : ends.filter((time) => toMinutes(time) <= limit).at(-1) ?? ends[0] ?? '';
  return { times: { from: start, to: end }, ends };
}

/**
 * 관리 불가 시간(W4): 날짜 + 시작·끝(누르기만 — W3와 같은 달력 팝업·15분 목록), 모든 담당자 / 누구, 메모.
 * ASSUMPTION: 하루 안의 구간만 넣는다(밤을 넘는 차단은 두 번 넣기). 끝 목록은 시작보다 늦은 15분 단위 + 영업 마감 시각.
 * ASSUMPTION: 담당자가 1명이면 스위치·칩을 숨기고 그 담당자로 넣는다(앞으로 생길 담당자는 포함하지 않음).
 */
/**
 * 관리 불가 시간 저장 거절 → 문구. 담당자 칸이 거절되면(숨긴 담당자·다른 매장, 422 VALIDATION_FAILED)
 * 다시 해도 같은 오류라 "잠시 뒤 다시"가 아니라 고르기를 안내한다(#86 리뷰).
 */
export function blockRejectText(err: unknown): string {
  if (err instanceof HttpError && err.code === 'VALIDATION_FAILED') {
    const fields = Array.isArray(err.details.fields) ? (err.details.fields as { field?: string }[]) : [];
    if (fields.some((f) => f.field === 'staffIds')) return '담당자를 다시 골라 주세요. 숨긴 담당자는 고를 수 없어요.';
    if (fields.some((f) => f.field === 'startAt' || f.field === 'endAt')) return '시작과 끝 시각을 확인해 주세요.';
    return '입력값을 확인해 주세요.';
  }
  return '저장하지 못했어요. 잠시 뒤 다시 해 주세요.';
}

function BlockForm({
  start,
  staff,
  businessHours,
  onDirty,
  onFieldFocus,
  busy,
  saving,
  setSaving,
  onSaved,
}: {
  start: EntryStart;
  staff: Staff[];
  businessHours: CalendarData['businessHours'];
  onDirty: (dirty: boolean) => void;
  onFieldFocus: FocusEventHandler<HTMLDivElement>;
  busy: boolean;
  saving: { readonly current: boolean };
  setSaving: (busy: boolean) => void;
  onSaved: (date: string) => void;
}) {
  const api = useCalendarApi();
  const phone = useIsPhone();
  const datePopoverContainer = useRef<HTMLDivElement>(null);
  const [date, setDate] = useState(start.date);
  const [times, setTimes] = useState({ from: start.time ?? '10:00', to: '' });
  const [allStaff, setAllStaff] = useState(false);
  const [who, setWho] = useState<string[]>(start.staffId ? [start.staffId] : staff.length === 1 ? [staff[0]!.id] : []);
  const [memo, setMemo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [around, setAround] = useState<CalendarData | null>(null);
  // 응답을 못 받으면 같은 내용·같은 키로 다시(설계 05 D5) — 차단이 두 개 생기지 않게.
  const blockKey = useRetryKey();
  const touch = () => onDirty(true);

  const choices = blockTimeChoices(date, businessHours);
  const { times: fitted, ends } = fitBlockTimes(choices, times.from, times.to, 120);
  const { from, to } = fitted;
  const startAt = from ? shopIso(date, from) : null;
  const endAt = to ? shopIso(date, to) : null;
  const ready = !!startAt && !!endAt && (allStaff || who.length > 0);

  useEffect(() => {
    let alive = true;
    api.range(date, date).then(
      (d) => alive && setAround(d),
      () => alive && setAround(null),
    );
    return () => {
      alive = false;
    };
  }, [api, date]);

  // 겹치는 예약 미리 알림(결정 R50) — 캘린더 겹침 표시와 같은 규칙(점유 = 시술 + 정리, 미지정 예약은 모든 차단)
  const overlapping = useMemo(() => {
    if (!around || !startAt || !endAt) return [];
    const draft = [{ id: 'new', startAt, endAt, allStaff, staffIds: who, memo: null }];
    return around.appointments.filter((a) => isShown(a) && overlappingBlocks({ ...a, blockedBy: undefined }, draft).length > 0);
  }, [around, startAt, endAt, allStaff, who]);

  const save = async () => {
    if (saving.current || !ready || !startAt || !endAt) return;
    setSaving(true);
    setError(null);
    try {
      const input = { startAt, endAt, allStaff, staffIds: allStaff ? [] : who, memo: memo.trim() || null };
      await api.createBlock(input, { idempotencyKey: blockKey.keyFor(JSON.stringify(input)) });
      blockKey.settle();
      onSaved(date);
    } catch (err) {
      if (err instanceof NetworkError) setError(NETWORK_TEXT);
      else {
        blockKey.settle();
        setError(blockRejectText(err));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <ResponsiveSidePanel.Body onFocusCapture={onFieldFocus} className={cn(sheetBodyClass(phone), 'gap-3.5')} style={{ maskImage: 'none' }}>
        <div className="grid gap-1.5">
          <label htmlFor="block-date" className="text-sm font-bold text-ink">
            날짜
          </label>
          <DateField
            id="block-date"
            popoverContainer={phone ? datePopoverContainer : undefined}
            value={date}
            onChange={(d) => {
              setDate(d);
              setTimes(fitBlockTimes(blockTimeChoices(d, businessHours), from, to, 60).times);
              touch();
            }}
          />
        </div>
        {from && to ? (
          <div className="flex gap-2.5">
            <div className="grid min-w-0 flex-1 gap-1.5">
              <label htmlFor="block-from" className="text-sm font-bold text-ink">
                시작
              </label>
              <TimeField
                id="block-from"
                value={from}
                options={choices.starts}
                phone={phone}
                onChange={(t) => {
                  setTimes(fitBlockTimes(choices, t, to, 60).times);
                  touch();
                }}
              />
            </div>
            <div className="grid min-w-0 flex-1 gap-1.5">
              <label htmlFor="block-to" className="text-sm font-bold text-ink">
                끝
              </label>
              <TimeField
                id="block-to"
                name="끝"
                value={to}
                options={ends}
                phone={phone}
                onChange={(t) => {
                  setTimes({ from, to: t });
                  touch();
                }}
              />
            </div>
          </div>
        ) : (
          <p role="status" className="text-sm text-ink-soft">이 날짜에는 선택할 수 있는 시간이 없어요.</p>
        )}
        {staff.length > 1 && (
          <>
            <Switch.Root
              checked={allStaff}
              onCheckedChange={(on) => {
                setAllStaff(on);
                touch();
              }}
              size="32"
              className="flex items-center justify-between"
            >
              <Switch.Label className="text-base">모든 담당자</Switch.Label>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              <Switch.HiddenInput />
            </Switch.Root>
            {!allStaff && (
              <div className="grid gap-2">
                <span className="pl-0.5 text-sm font-medium" id="who-label">
                  누구
                </span>
                <div role="group" aria-labelledby="who-label" className="flex flex-wrap gap-2">
                  {staff.map((s) => (
                    <Chip.Toggle
                      key={s.id}
                      variant="outlineStrong"
                      size="medium"
                      checked={who.includes(s.id)}
                      onCheckedChange={(on) => {
                        setWho((w) => (on ? [...w, s.id] : w.filter((x) => x !== s.id)));
                        touch();
                      }}
                    >
                      <CheckboxHiddenInput />
                      <Chip.Label>{s.name}</Chip.Label>
                    </Chip.Toggle>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        <Field.Root>
          <Field.Header>
            <Field.Label>
              메모 <Field.IndicatorText>(선택)</Field.IndicatorText>
            </Field.Label>
          </Field.Header>
          <TextField.Root size="large">
            <TextField.Input
              value={memo}
              onChange={(e) => {
                setMemo(e.target.value);
                touch();
              }}
            />
          </TextField.Root>
        </Field.Root>
        {overlapping.length > 0 && (
          <Callout.Root tone="warning">
            <Callout.Content>
              <Callout.Title>이 시간에 예약 {overlapping.length}건이 있어요</Callout.Title>
              <Callout.Description>
                {overlapping.map((a) => `${a.customerName} · ${shopTime(a.startAt)} ${a.menuName ?? ''}`.trim()).join(', ')}. 예약은 그대로
                두고 캘린더에 겹침으로 표시해요.
              </Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
        {error && (
          <Callout.Root tone="critical" role="alert">
            <Callout.Content>
              <Callout.Title>저장하지 못했어요</Callout.Title>
              <Callout.Description>{error}</Callout.Description>
            </Callout.Content>
          </Callout.Root>
        )}
      </ResponsiveSidePanel.Body>
      <ResponsiveSidePanel.Footer className={sheetFootClass(phone)}>
        <ActionButton variant="brandSolid" size="large" flexGrow={1} disabled={!ready} loading={busy} onClick={save}>
          저장
        </ActionButton>
      </ResponsiveSidePanel.Footer>
      {phone && <div ref={datePopoverContainer} />}
    </>
  );
}
