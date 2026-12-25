// 홈 예약 카드(F01) — 목록 행과 상세. 빈 칸(이름·번호·메뉴)은 칸마다 [비우기]나 [수정]을 골라야 수락된다(M5-R17, D-153).
// "메뉴 확인"이 붙은 메뉴는 원장이 메뉴를 고르거나 비워야 수락된다(D-155).
// 수락 요청·결과 처리는 홈(CompletionHomePreview)이 맡는다 — 결과를 모를 때 최초 요청을 그대로 다시 보내려고(D14).
import { ActionButton, Badge, Chip, Field, RadioGroupItemHiddenInput, TextField } from '@seed-design/react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DateField, TimeField } from '@/components/DateTimeFields';
import { validateCustomerPatch } from '@bv/customers';
import type { BlankField } from '@bv/contracts';
import { channelText, confirmationSmsText, customerText, expiringText, isChangeCancel, remainingBlanks, type BookingAcceptRequest, type BookingCard, type BookingPreview, type CardsApi, type HomeCard } from '@/features/cards/api';
import { shopIso, warningText } from '@/features/calendar/bookingText';
import { appointmentStartTimes, shopDate, shopTime } from '@/features/calendar/model';
import { formatPhone } from '@/features/customers/model';
import { useIsPhone } from '@/lib/useLayout';
import { useLoad } from '@/lib/useLoad';
import type { DismissReason } from '@/features/cards/api';
import { CardEvidence } from './CardEvidence';
import { DismissCardButton } from './DismissCardButton';
import { LoadingState } from '@/components/states/DataState';

export const when = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
export const whenText = (iso: string) => when.format(new Date(iso));

/** "메뉴 확인"(D-155): 추천으로 넣은 메뉴이거나, 못 맞춰 연락에 적힌 이름만 있는 메뉴. 뒤쪽은 서버가 표시를 빠뜨려도 같게 그린다. */
const needsMenuCheck = (card: BookingCard) => card.menuCheck || (!card.menu && !!card.menuText);
const PAST_VISIT = <Badge.Root tone="neutral" variant="weak" size="medium"><Badge.Label>다녀간 예약</Badge.Label></Badge.Root>;
const MENU_CHECK = <Badge.Root tone="warning" variant="weak" size="medium"><Badge.Label>메뉴 확인</Badge.Label></Badge.Root>;

/** 1분마다 바뀌는 지금 시각 — 열어 둔 홈에서도 "곧 사라져요" 표식이 기준을 넘으면 붙고 만료되면 빠진다. */
function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}


export function CustomerDeclinedBadge({ card }: { card: HomeCard }) {
  if (!('customerDeclined' in card) || card.customerDeclined !== true) return null;
  return <Badge.Root tone="critical" variant="weak" size="medium"><Badge.Label>손님이 거절함</Badge.Label></Badge.Root>;
}

/** 홈 목록의 예약·문의 카드 한 줄. */
export function HomeCardRow({ card }: { card: Exclude<HomeCard, { kind: 'booking_revert_sms' | 'follow_up' }> }) {
  const status = card.kind !== 'booking_registration' ? card.summary
    : card.timeCheck ? '날짜를 확인해 주세요'
    : card.warnings.length ? '겹치는 일정이 있어요'
    : card.menu?.name ?? card.menuText ?? '메뉴 비어 있음';
  const expiring = expiringText(card.expiresAt, useMinuteClock());
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 text-sm">
        <Badge.Root tone={card.kind === 'inquiry' ? 'neutral' : 'brand'} variant="weak" size="medium">
          <Badge.Label>{card.kind === 'inquiry' ? (card.relayed ? '전달받은 문의' : '문의') : card.kind === 'booking_change' ? '예약 변경' : card.kind === 'booking_cancel' ? '예약 취소' : '예약'}</Badge.Label>
        </Badge.Root>
        <strong className="text-base">{card.kind === 'inquiry' && card.relayed ? '손님 미지정' : customerText(card.customer)}</strong>
        {card.kind === 'booking_registration' && card.timeCheck && (
          <Badge.Root tone="warning" variant="weak" size="medium"><Badge.Label>시간 확인</Badge.Label></Badge.Root>
        )}
        {card.kind === 'booking_registration' && card.pastVisit && PAST_VISIT}
        {card.kind === 'booking_registration' && card.nameMismatch && (
          <Badge.Root tone="warning" variant="weak" size="medium"><Badge.Label>이름 확인</Badge.Label></Badge.Root>
        )}
        {card.kind === 'booking_registration' && needsMenuCheck(card) && MENU_CHECK}
        {/* 취소 카드는 요약에 날짜만 오는 일이 있어, 대상 예약이 하나로 정해졌으면 그 시각을 붙인다(12/21 사용자 QA). */}
        {card.kind === 'booking_cancel' && card.target && (
          <time dateTime={card.target.startAt} className="tabular-nums text-ink-soft">{whenText(card.target.startAt)} 예약</time>
        )}
        {isChangeCancel(card) && <time dateTime={card.receivedAt} className="text-ink-soft">{whenText(card.receivedAt)} 받음</time>}
        <CustomerDeclinedBadge card={card} />
        {expiring && <Badge.Root tone="critical" variant="weak" size="medium"><Badge.Label>{expiring}</Badge.Label></Badge.Root>}
      </span>
      {/* 예약 카드는 요약 줄에 날짜·시각을 둔다 — "문자 · 메뉴 비어 있음"만으로는 어느 예약인지 몰라 상세를 열어야 했다(12/21 사용자 QA). */}
      <span className="mt-1 block text-sm text-ink-soft">
        {channelText(card.channel)} · {card.kind === 'booking_registration' && !card.timeCheck && (
          card.startAt ? <><time dateTime={card.startAt} className="tabular-nums">{whenText(card.startAt)}</time> · </> : '날짜·시각 비어 있음 · '
        )}{status}
      </span>
    </>
  );
}

export interface PendingAccept {
  cardId: string;
  body: BookingAcceptRequest;
  key: string;
  label: string;
  sending?: boolean;
  /** 응답을 못 받아(5xx·네트워크) 결과를 모른다. 이때만 [다시 확인]을 보인다. */
  unknown?: boolean;
}

type InspectorApi = Pick<CardsApi, 'preview' | 'menus' | 'evidence'>;

const BLANK_NAME: Record<BlankField, string> = { customerName: '이름', customerPhone: '전화번호', menu: '메뉴' };
const NO_CALENDAR = { data: { appointments: [], blocks: [], businessHours: null }, startAt: '' };
const CUSTOM = 'custom';
/** 수락하려면 채울 곳. 상세의 묶음(Need)마다 하나씩이다. */
type NeedField = BlankField | 'nameCheck' | 'startAt';

export function BookingInspector({ card, pending, api, onAccept, onRetry, onDismiss, renameRejected, onRenameEdit }: {
  card: BookingCard;
  renameRejected?: boolean;
  onRenameEdit: () => void;
  /** 보내는 중이거나 결과를 모르는 앞선 수락. 있으면 입력을 잠근다. 결과를 모를 때만 [다시 확인]을 보인다. */
  pending?: PendingAccept;
  /** 수락 전 미리 보기(남은 빈 칸·경고·확정 문자)와 메뉴 목록. 미리 보기가 실패하면 빈 칸은 카드 값으로 세고, 경고는 카드에 처음 적힌 시각 기준이라고 밝힌다. */
  api: InspectorApi;
  onAccept: (body: BookingAcceptRequest) => void;
  onRetry: () => void;
  /** [치우기] — 3초 실행 취소는 홈이 맡는다(S3-R3). 보내는 중이거나 결과를 모르는 수락이 있으면 숨긴다. */
  onDismiss: (reason?: DismissReason) => void;
}) {
  const phoneLayout = useIsPhone();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  // undefined = 손대지 않음. 값이 있는 칸은 [고치기]를 눌러야 입력 칸이 열린다(설계 20 D2).
  const [name, setName] = useState<string>();
  const [selectedName, setSelectedName] = useState<{ key: string; choice: string; input: string }>();
  const [phone, setPhone] = useState<string>();
  const [menuId, setMenuId] = useState<string>();
  const [cleared, setCleared] = useState<BlankField[]>([]); // 원장이 [비우기]로 확인한 빈 칸
  const [editTime, setEditTime] = useState(false);
  const [asked, setAsked] = useState<NeedField>(); // 막힌 [수락]을 눌러 데려간 칸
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
  const mismatch = card.nameMismatch;
  const mismatchKey = JSON.stringify(mismatch);
  const nameChoice = selectedName?.key === mismatchKey ? selectedName.choice : '';
  const rename = validateCustomerPatch({ name: selectedName?.input ?? '' });
  const renameError = nameChoice === 'rename' && (renameRejected ? '서버에서 이름을 확인하지 못했어요. 이름을 다시 적어 주세요.' : !rename.ok ? '이름을 적어 주세요.' : undefined);
  const nameCheck: BookingAcceptRequest['nameCheck'] = mismatch && nameChoice === 'rename' && rename.ok && rename.value.name && !renameError
    ? { choice: 'rename', name: rename.value.name }
    : mismatch && nameChoice === 'keep' ? { choice: 'keep' } : undefined;
  const finalName = nameIn || card.customer.name;
  const finalPhone = phoneIn || card.customer.phone;
  const changes: BookingAcceptRequest['changes'] = {};
  if (nameIn && nameIn !== card.customer.name) changes.customerName = nameIn;
  if (phoneIn && phoneIn !== card.customer.phone) changes.customerPhone = phoneIn;
  if (startAt && (card.timeCheck || startAt !== card.startAt)) changes.startAt = startAt;
  const menuCheck = needsMenuCheck(card);
  // D-163: 메뉴 확인 카드는 추천을 그대로 골라도 그 메뉴를 보낸다(카드와 같은 id, 원장이 누른 메뉴만 별칭으로 기억). 표시 없는 카드는 바꿨을 때만 보낸다.
  if (menuId && (menuCheck || menuId !== card.menu?.id)) changes.menuId = menuId;
  // 카드 경고는 서버가 카드의 원래 시각(card.startAt)으로 낸 것이다. 시각을 고치면 그 시각으로 다시 받는다(ST-M5-22).
  const moved = changes.startAt && !Number.isNaN(Date.parse(changes.startAt)) ? changes.startAt : null;
  const fresh = useAcceptPreview(card, changes, api);
  // 확인받을 빈 칸은 서버가 본 것(미리 보기)을 따른다. 받는 중이거나 못 받으면 카드 값으로 센다 — 어긋나면 서버가 422로 막는다.
  // D-164: 못 맞춘 메뉴(메뉴 확인인데 메뉴가 없음)는 미리 보기 blanks에 menu가 없어도 확인 대상으로 센다 — [메뉴 고르기]나 [비우기].
  const local = remainingBlanks(card, changes);
  const need: BlankField[] = !fresh ? local : menuCheck && local.includes('menu') && !fresh.blanks.includes('menu') ? [...fresh.blanks, 'menu'] : fresh.blanks;
  const blank = (field: BlankField) => need.includes(field) || remainingBlanks(card, {}).includes(field);
  const choice = (field: BlankField, input: string | undefined) => cleared.includes(field) ? 'clear' : input !== undefined ? 'edit' : '';
  const choose = (field: BlankField, set: (value: string | undefined) => void) => (value: string) => {
    setCleared((all) => [...all.filter((f) => f !== field), ...(value === 'clear' ? [field] : [])]);
    set(value === 'edit' ? '' : undefined);
  };
  // 경고 문구는 그 경고를 낸 시각으로 만든다(휴무일·영업시간은 날짜가 있어야 한다 — 없으면 Invalid time value).
  // 미리 보기를 못 쓰면 원래 시각 기준임을 밝힌다. 시간 확인 카드는 원장이 고르기 전에는 경고를 미룬다.
  const at = moved ?? (card.timeCheck ? null : card.startAt);
  // 미리 보기를 기다리는 동안: 시각·메뉴를 안 고쳤으면 카드 경고를 그대로 보이고, 고쳤으면 새 경고가 올 때까지 수락을 막는다(#248·#257 리뷰).
  // 메뉴만 바꿔도 예약 길이·정리 시간이 달라져 겹침·영업시간 경고가 새로 생길 수 있다.
  const menuChanged = changes.menuId !== undefined && changes.menuId !== card.menu?.id;
  const waitingFresh = fresh === undefined && (!!moved || menuChanged);
  const shown = fresh && at ? { warnings: fresh.warnings, at, original: false }
    : waitingFresh || !at || !card.startAt ? { warnings: [], at: '', original: false }
    : { warnings: card.warnings, at: card.startAt, original: !!moved };
  // ASSUMPTION: 수락 전 확정 문자 한 줄은 미리 보기의 판정을 따른다. 못 받았으면 번호가 없을 때만 알린다(보낸다고 넘겨짚지 않는다).
  // 번호 [수정]으로 연 입력 칸이 아직 비어 있는 동안은 감춘다 — 번호를 치면 미리 보기 판정을 따른다.
  const sms = phone !== undefined && !finalPhone ? null
    : fresh ? `${fresh.confirmationSms.willSend ? '수락하면 ' : ''}${confirmationSmsText(fresh.confirmationSms)}`
    : finalPhone ? null : '번호가 없어 문자를 못 보내요.';
  // D-163: 추천으로 넣은 메뉴는 원장이 메뉴를 한 번 눌러야 [수락]이 켜진다(시간 확인과 같은 방식).
  // [수락]이 꺼진 이유를 버튼 옆에 쉬운 말로 남긴다(12/21 사용자 QA) — 수락 조건은 바로 아래 canAccept 그대로다.
  const opened = { customerName: name, customerPhone: phone, menu: menuId }; // 빈 칸에서 [수정]을 골랐는지
  const left = ([
    mismatch && !nameCheck && ['nameCheck', nameChoice === 'rename' ? '사용할 이름 적기' : '이름 고르기'],
    !startAt && ['startAt', '날짜·시각 고르기'],
    !finalName && !finalPhone && ['customerName', '이름이나 번호 채우기'],
    ...need.filter((field) => !cleared.includes(field)).map((field) => [field,
      opened[field] !== undefined ? (field === 'menu' ? '메뉴 고르기' : `${BLANK_NAME[field]} 적기`)
      : field === 'menu' && menuCheck ? '메뉴 [비우기]나 [메뉴 고르기]' : `${BLANK_NAME[field]} [비우기]나 [수정] 고르기`]),
    menuCheck && card.menu && !menuId && ['menu', '메뉴 고르기'],
  ] as (false | null | undefined | '' | [NeedField, string])[]).filter((item): item is [NeedField, string] => !!item);
  const canAccept = left.length === 0 && !waitingFresh && !pending;
  const askText = left.find(([field]) => field === asked)?.[1];
  const needProps = (field: NeedField) => ({ field, ask: asked === field ? askText : undefined });
  /** 막힌 [수락]을 누르면 저장하지 않고, 화면에서 가장 위에 있는 남은 칸으로 데려간다. 값은 대신 고르지 않는다(M5-R17). */
  const guide = () => {
    const target = [...panel.current?.querySelectorAll<HTMLElement>('[data-need]') ?? []].find((el) => left.some(([field]) => field === el.dataset.need));
    if (!target) return;
    setAsked(target.dataset.need as NeedField);
    target.scrollIntoView?.({ block: 'center' });
    ['input:not([type=radio])', 'input:checked', 'input', 'button'].map((q) => target.querySelector<HTMLElement>(q)).find((el) => !!el)?.focus({ preventScroll: true });
  };
  // 묶음 이름은 낭독기가 "메뉴 확인" 한 번만 읽게 한다(보이는 제목 "메뉴"는 그대로).
  const menuTitle = <span className="flex items-center gap-2"><span aria-hidden>메뉴</span> {MENU_CHECK}</span>;
  const menuNote = card.menuText && <p className="text-sm">연락에 적힌 시술명: {card.menuText}</p>;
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
        <p className="text-sm text-ink-soft">{channelText(card.channel)} · {whenText(card.receivedAt)} 받음</p>
        <p className="text-sm">{card.summary}</p>
        <CardEvidence cardId={card.id} load={api.evidence} />
        <CustomerDeclinedBadge card={card} />
        {card.pastVisit && <div className="space-y-1">
          {PAST_VISIT}
          <p className="text-sm text-ink-soft">수락하면 지난 예약으로 기록하고 확정 문자는 보내지 않아요.</p>
        </div>}
        <fieldset disabled={!!pending} className="space-y-4">
          {/* 명단 손님에 붙은 카드는 값이 있는 이름·번호를 못 고친다(계약 422 CUSTOMER_LOCKED) — 고객 화면에서 고친다. 빈 칸은 채울 수 있다. */}
          <Need {...needProps('customerName')}>{blank('customerName') ? (
            <Blank title="이름이 비어 있어요" value={choice('customerName', name)} onChange={choose('customerName', setName)}>
              {name !== undefined && <Slot label="이름" value={null} input={name} onInput={setName} />}
            </Blank>
          ) : <Slot label="이름" value={card.customer.name} input={name} onInput={setName} locked={!!card.customer.id} />}</Need>
          {mismatch && (
            <Need {...needProps('nameCheck')}><fieldset className="space-y-2">
              <legend className="text-sm font-semibold">이름 확인</legend>
              <p className="text-sm text-ink-soft">명단과 폰 연락처의 이름이 달라요. 사용할 이름을 골라 주세요.</p>
              <Chip.RadioRoot aria-label="이름 고르기" value={nameChoice}
                onValueChange={(choice) => {
                  onRenameEdit();
                  setSelectedName({ key: mismatchKey, choice, input: mismatch.contactName });
                }} className="flex flex-wrap gap-2">
                <Chip.RadioItem value="keep" variant="solid" size="medium">
                  <RadioGroupItemHiddenInput /><Chip.Label>명단 이름 그대로 · {mismatch.rosterName}</Chip.Label>
                </Chip.RadioItem>
                <Chip.RadioItem value="rename" variant="solid" size="medium">
                  <RadioGroupItemHiddenInput /><Chip.Label>연락처 이름으로 고치기 · {mismatch.contactName}</Chip.Label>
                </Chip.RadioItem>
              </Chip.RadioRoot>
              {!nameChoice && <p className="text-sm text-ink-soft">이름을 골라야 수락돼요.</p>}
              {nameChoice === 'rename' && <Field.Root invalid={!!renameError}>
                <Field.Header><Field.Label>사용할 고객 이름</Field.Label></Field.Header>
                <TextField.Root size="large"><TextField.Input value={selectedName?.input ?? ''} onChange={(event) => {
                  onRenameEdit();
                  setSelectedName({ key: mismatchKey, choice: 'rename', input: event.target.value });
                }} /></TextField.Root>
                {renameError && <Field.Footer><Field.ErrorMessage>{renameError}</Field.ErrorMessage></Field.Footer>}
              </Field.Root>}
            </fieldset></Need>
          )}
          <Need {...needProps('customerPhone')}>{blank('customerPhone') ? (
            <Blank title="전화번호가 비어 있어요" value={choice('customerPhone', phone)} onChange={choose('customerPhone', setPhone)}>
              {phone !== undefined && <Slot label="전화번호" value={null} input={phone} onInput={setPhone} type="tel" />}
            </Blank>
          ) : <Slot label="전화번호" value={card.customer.phone && formatPhone(card.customer.phone)} input={phone} onInput={setPhone} locked={!!card.customer.id} type="tel" />}</Need>
          {!finalName && !finalPhone && <p className="text-sm text-ink-soft">이름이나 번호 중 하나는 [수정]으로 채워야 수락돼요.</p>}
          {!card.pastVisit && sms && <p className="text-sm text-ink-soft">{sms}</p>}
          <Need {...needProps('startAt')}><section className="space-y-2">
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
          </section></Need>
          <Need {...needProps('menu')}>{menuCheck && card.menu ? (
            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold">{menuTitle}</legend>
              {menuNote}
              <MenuPick api={api} value={menuId ?? ''} onChange={setMenuId} suggested={card.menu.id} />
              {!menuId && <p className="text-sm text-ink-soft">메뉴를 골라야 수락돼요.</p>}
            </fieldset>
          ) : blank('menu') ? (
            <Blank title={menuCheck ? menuTitle : '메뉴가 비어 있어요'} note={menuNote} edit={menuCheck ? '메뉴 고르기' : undefined}
              value={choice('menu', menuId)} onChange={choose('menu', setMenuId)}>
              {menuId !== undefined && <MenuPick api={api} value={menuId} onChange={setMenuId} />}
            </Blank>
          ) : menuId !== undefined ? (
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">메뉴</h3>
                {/* 닫으면 그사이 고른 메뉴는 버린다 — 카드의 메뉴 그대로 수락된다. */}
                <ActionButton type="button" variant="ghost" size="small" onClick={() => setMenuId(undefined)}>닫기</ActionButton>
              </div>
              <MenuPick api={api} value={menuId} onChange={setMenuId} />
            </section>
          ) : (
            <p className="flex items-center justify-between gap-2 text-sm">
              <span><span className="font-semibold">메뉴</span> {card.menu?.name}</span>
              <ActionButton type="button" variant="ghost" size="small" onClick={() => setMenuId(card.menu?.id ?? '')}>메뉴 고치기</ActionButton>
            </p>
          )}</Need>
          {waitingFresh && <p role="status" className="text-sm text-ink-soft">{moved ? '고친 시각의 겹침을 확인하는 중이에요.' : '바꾼 메뉴의 겹침을 확인하는 중이에요.'}</p>}
          {shown.warnings.map((warning) => (
            <p key={warning.code} className="break-keep text-sm text-critical-text">
              {warningText(warning, { ...NO_CALENDAR, startAt: shown.at })}
              {shown.original && ` (카드에 처음 적힌 ${whenText(shown.at)} 기준이에요. 고친 시각은 수락할 때 다시 확인해요.)`}
            </p>
          ))}
        </fieldset>
        {pending?.unknown ? (
          <div className="space-y-2">
            <p role="status" className="text-sm">앞서 보낸 수락의 결과를 확인하지 못했어요. 같은 내용으로 다시 확인해요.</p>
            <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" loading={pending.sending} onClick={onRetry}>다시 확인</ActionButton>
          </div>
        ) : (
          <div className="grid gap-2">
            <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" disabled={!canAccept && (!left.length || !!pending)} loading={pending?.sending}
              aria-disabled={!canAccept || undefined} data-disabled={canAccept ? undefined : ''}
              aria-describedby={left.length ? `accept-left-${card.id}` : undefined}
              onClick={() => !canAccept ? guide() : onAccept({ cardVersion: card.cardVersion, changes, ...(need.length ? { clearedBlanks: need } : {}), ...(nameCheck ? { nameCheck } : {}) })}>수락</ActionButton>
            {!pending && left.length > 0 && <p id={`accept-left-${card.id}`} className="text-sm text-ink-soft">수락하려면 남은 것: {left.map(([, text]) => text).join(' · ')}</p>}
            {!pending && <DismissCardButton onDismiss={onDismiss} />}
          </div>
        )}
      </div>
    </aside>
  );
}

/** 지금 고친 값으로 수락하면 어떻게 되는지 서버에 묻는다. 받는 중이면 undefined, 실패하면 null. */
function useAcceptPreview(card: BookingCard, changes: BookingAcceptRequest['changes'], api: InspectorApi): BookingPreview | null | undefined {
  const [result, setResult] = useState<{ key: string; data: BookingPreview | null }>();
  // 상위가 그릴 때마다 창구가 새로 와도 다시 묻지 않게 마지막 것만 쥔다.
  const latest = useRef(api);
  latest.current = api;
  const key = JSON.stringify(changes);
  useEffect(() => {
    let alive = true;
    // 글자를 칠 때마다 묻지 않게 잠깐 기다린다. 처음 열 때는 바로 묻는다.
    const timer = setTimeout(() => {
      latest.current.preview(card.id, { cardVersion: card.cardVersion, changes: JSON.parse(key) as BookingAcceptRequest['changes'] })
        .then((data) => data.kind === 'booking_registration' ? data : null, () => null).then((data) => { if (alive) setResult({ key, data }); });
    }, key === '{}' ? 0 : 300);
    return () => { alive = false; clearTimeout(timer); };
  }, [key, card.id, card.cardVersion]);
  return result?.key === key ? result.data : undefined;
}

/** 채워야 할 수 있는 칸 묶음. 막힌 [수락]을 누르면 여기로 오고(guide), 남은 일을 바로 위에 알린다. */
function Need({ field, ask, children }: { field: NeedField; ask?: string; children: ReactNode }) {
  return (
    <div data-need={field} className={ask ? 'space-y-2 rounded-lg border border-brand-line bg-brand-weak p-3' : undefined}>
      {ask && <p role="alert" className="text-sm font-semibold">먼저 해 주세요: {ask}</p>}
      {children}
    </div>
  );
}

/** 빈 칸 하나의 확인: [비우기]나 [수정]을 골라야 수락할 수 있다(M5-R17, D-153). [수정]을 고르면 children(입력)을 보인다. */
function Blank({ title, note, edit = '수정', value, onChange, children }: {
  title: ReactNode; note?: ReactNode; edit?: string; value: string; onChange: (value: string) => void; children?: ReactNode;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-semibold">{title}</legend>
      {note}
      <Chip.RadioRoot value={value} onValueChange={onChange} className="flex flex-wrap gap-2">
        <Chip.RadioItem value="clear" variant="solid" size="medium"><RadioGroupItemHiddenInput /><Chip.Label>비우기</Chip.Label></Chip.RadioItem>
        <Chip.RadioItem value="edit" variant="solid" size="medium"><RadioGroupItemHiddenInput /><Chip.Label>{edit}</Chip.Label></Chip.RadioItem>
      </Chip.RadioRoot>
      {children}
    </fieldset>
  );
}

export function MenuPick({ api, value, onChange, suggested }: { api: InspectorApi; value: string; onChange: (id: string) => void; suggested?: string }) {
  const { state, reload } = useLoad(useCallback(() => api.menus(), [api]));
  if (state.status === 'loading') return <LoadingState shape="line" label="메뉴를 불러오는 중이에요." />;
  if (state.status === 'error') return <p className="text-sm">메뉴를 불러오지 못했어요. <ActionButton type="button" variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton></p>;
  if (!state.data.length) return <p className="text-sm text-ink-soft">등록된 메뉴가 없어요. 비우기를 골라 주세요.</p>;
  return (
    <Chip.RadioRoot aria-label="메뉴 고르기" value={value} onValueChange={onChange} className="flex flex-wrap gap-2">
      {state.data.map((menu) => (
        <Chip.RadioItem key={menu.id} value={menu.id} variant="solid" size="medium"><RadioGroupItemHiddenInput /><Chip.Label>{menu.name}{menu.id === suggested && ' · 추천'}</Chip.Label></Chip.RadioItem>
      ))}
    </Chip.RadioRoot>
  );
}

/** 카드 칸 하나: 값이 있으면 글 + [고치기](locked면 글만), 고치는 중이거나 빈 칸을 [수정]하면 입력. */
function Slot({ label, value, input, onInput, locked, type }: {
  label: string; value: string | null; input: string | undefined; onInput: (value: string) => void; locked?: boolean; type?: string;
}) {
  if (value && input === undefined) {
    return (
      <p className="flex items-center justify-between gap-2 text-sm">
        <span><span className="font-semibold">{label}</span> {value}</span>
        {!locked && <ActionButton type="button" variant="ghost" size="small" onClick={() => onInput(value)}>{label} 고치기</ActionButton>}
      </p>
    );
  }
  return (
    <Field.Root>
      {/* 빈 칸은 위에 "…가 비어 있어요" 제목이 있어 보이는 제목을 또 두지 않는다(낭독기 이름은 남긴다). */}
      <Field.Header className={value ? undefined : 'sr-only'}><Field.Label>{label}</Field.Label></Field.Header>
      <TextField.Root size="large"><TextField.Input type={type} value={input ?? ''} onChange={(event) => onInput(event.target.value)} /></TextField.Root>
    </Field.Root>
  );
}
