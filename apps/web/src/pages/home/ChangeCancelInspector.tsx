import { ActionButton, Chip, RadioGroupItemHiddenInput } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import type { CardTarget } from '@bv/contracts';
import { DateField, TimeField } from '@/components/DateTimeFields';
import { shopIso, warningText } from '@/features/calendar/bookingText';
import { appointmentStartTimes, shopDate, shopTime } from '@/features/calendar/model';
import { channelText, confirmationSmsText, customerText, type BookingAcceptRequest, type CardPreview, type CardsApi, type ChangeCancelCard } from '@/features/cards/api';
import { HttpError, isRecord } from '@/lib/http';
import { useIsPhone } from '@/lib/useLayout';
import { CustomerDeclinedBadge, MenuPick, whenText, type PendingAccept } from './BookingInspector';
import type { DismissReason } from '@/features/cards/api';
import { CardEvidence } from './CardEvidence';
import { DismissCardButton } from './DismissCardButton';

function conflictTarget(value: unknown): CardTarget | undefined {
  if (isRecord(value) && typeof value.appointmentId === 'string' && typeof value.version === 'number' &&
    typeof value.startAt === 'string' && Number.isFinite(Date.parse(value.startAt)) && typeof value.durationMin === 'number' &&
    (value.menu === null || (isRecord(value.menu) && typeof value.menu.id === 'string' && typeof value.menu.name === 'string'))) {
    return { appointmentId: value.appointmentId, version: value.version, startAt: value.startAt, durationMin: value.durationMin,
      menu: value.menu === null ? null : { id: value.menu.id as string, name: value.menu.name as string } };
  }
}

const targetText = (target: Pick<CardTarget, 'startAt' | 'durationMin' | 'menu'>) =>
  `${whenText(target.startAt)} · ${target.durationMin}분 · ${target.menu?.name ?? '메뉴 없음'}`;

export function ChangeCancelInspector({ card, api, pending, conflict, onAccept, onRetry, onDismiss }: {
  card: ChangeCancelCard;
  api: CardsApi;
  pending?: PendingAccept;
  conflict?: { request: BookingAcceptRequest; error: HttpError };
  onAccept: (body: BookingAcceptRequest) => void;
  onRetry: () => void;
  onDismiss: (version: number, reason?: DismissReason) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const phone = useIsPhone();
  const change = card.kind === 'booking_change' ? card : null;
  const timeCheck = change?.timeCheck;
  const [targetId, setTargetId] = useState('');
  const [start, setStart] = useState('');
  const [editMenu, setEditMenu] = useState(false);
  const [menuId, setMenuId] = useState('');
  const [keepMenu, setKeepMenu] = useState(false);
  const [sendSms, setSendSms] = useState(true);
  const [date, setDate] = useState(card.target ? shopDate(Date.parse(card.target.startAt)) : '');
  const [time, setTime] = useState(card.target ? shopTime(card.target.startAt) : '');
  const [preview, setPreview] = useState<{ key: string; value: CardPreview | HttpError | null }>();
  const [attempt, retryPreview] = useState(0);
  const target = card.target ?? card.targetCandidates.find(({ appointmentId }) => appointmentId === targetId);
  const acceptError = conflict?.request.targetAppointmentId === (targetId || undefined) ? conflict?.error : undefined;
  const changedTarget = acceptError?.code === 'TARGET_CHANGED' ? conflictTarget(acceptError.details.target) : undefined;
  const newVersion = acceptError?.code === 'TARGET_CHANGED' ? acceptError.details.cardVersion : undefined;
  const canReaccept = !!changedTarget && typeof newVersion === 'number' && newVersion >= card.cardVersion;
  const cardVersion = canReaccept ? newVersion : card.cardVersion;
  const chosenStart = start === 'custom' ? (date && time ? shopIso(date, time) : '') : start;
  const checkMenu = !!change && (change.menuCheck || (!change.menu && !!change.menuText));
  const ready = !!target && (!(timeCheck || start === 'custom') || !!chosenStart) && (!checkMenu || !!menuId || (!change?.menu && keepMenu));
  const request: BookingAcceptRequest = {
    cardVersion,
    changes: { ...(chosenStart && { startAt: chosenStart }), ...(menuId && { menuId }), ...(!sendSms && { sendConfirmation: false }) },
    ...(!card.target && target && { targetAppointmentId: target.appointmentId }),
  };
  const key = ready && acceptError?.code !== 'TARGET_CANCELLED' ? JSON.stringify(request) : '';
  useEffect(() => {
    if (!key) return;
    let active = true;
    const timer = setTimeout(() => {
      void api.preview(card.id, JSON.parse(key) as BookingAcceptRequest).then(
        (value) => { if (active) setPreview({ key, value }); },
        (error: unknown) => { if (active) setPreview({ key, value: error instanceof HttpError ? error : null }); },
      );
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [api, card.id, key, attempt]);
  const value = key && preview?.key === key ? preview.value : undefined;
  const previewError = value instanceof HttpError ? value : undefined;
  const cancelled = acceptError?.code === 'TARGET_CANCELLED' || previewError?.code === 'TARGET_CANCELLED';
  const fresh = value && !(value instanceof HttpError) && value.kind === card.kind ? value : undefined;
  const current = fresh?.target ?? conflictTarget(previewError?.details.target) ?? changedTarget ?? target;
  const next = fresh?.kind === 'booking_change' ? fresh : null;
  const nextAt = next?.startAt ?? (chosenStart || change?.startAt || current?.startAt);
  const nextMenu = next ? next.menu : change?.menu ?? current?.menu;
  const warnings = next?.warnings ?? (!chosenStart && !menuId && !changedTarget ? change?.warnings : undefined) ?? [];
  const timeChoices = [...new Set([timeCheck?.ruleStartAt, timeCheck?.modelStartAt].filter((iso): iso is string => !!iso))];
  const { all, inside } = appointmentStartTimes(date || shopDate(Date.now()), null);
  const unexpected = (value !== undefined && !fresh && !previewError) || (previewError && !['TARGET_CHANGED', 'TARGET_CANCELLED'].includes(previewError.code));
  const needsDismiss = (acceptError?.code === 'TARGET_CHANGED' && !canReaccept) ||
    (previewError?.code === 'TARGET_CHANGED' && !conflictTarget(previewError.details.target));
  const canAccept = ready && !pending && !cancelled && !needsDismiss && !unexpected &&
    (!!fresh || (previewError?.code === 'TARGET_CHANGED' && !!conflictTarget(previewError.details.target)));

  return (
    <aside ref={panel} tabIndex={-1} aria-label={change ? '예약 변경 카드 상세' : '예약 취소 카드 상세'}
      className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">{change ? '예약 변경' : '예약 취소'}</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm text-ink-soft">{customerText(card.customer)} · {channelText(card.channel)} · {whenText(card.receivedAt)} 받음</p>
        <p className="text-sm">{card.summary}</p>
        <CardEvidence cardId={card.id} load={api.evidence} />
        <CustomerDeclinedBadge card={card} />
        <fieldset disabled={!!pending} className="space-y-4">
          {card.targetCandidates.length > 0 && (
            <Chip.RadioRoot aria-label="대상 예약 고르기" value={targetId} onValueChange={setTargetId} className="flex flex-wrap gap-2">
              {card.targetCandidates.map((candidate) => (
                <Chip.RadioItem key={candidate.appointmentId} value={candidate.appointmentId} size="medium" variant="solid">
                  <RadioGroupItemHiddenInput /><Chip.Label>{targetText(candidate)}</Chip.Label>
                </Chip.RadioItem>
              ))}
            </Chip.RadioRoot>
          )}
          {card.candidateTotal > card.targetCandidates.length && !card.target && card.targetCandidates.length > 0 &&
            <p className="text-sm text-ink-soft">그 밖에 {card.candidateTotal - card.targetCandidates.length}건</p>}
          {!target && <p className="text-sm">{card.targetCandidates.length ? '대상 예약을 골라 주세요.' : '대상 예약을 찾을 수 없어요.'}</p>}
          {cancelled ? <p role="status" className="text-sm">예약이 이미 취소됐어요. 카드를 치워 주세요.</p>
            : current && (
              <>
                {(card.targetChanged || changedTarget || previewError?.code === 'TARGET_CHANGED') &&
                  <p role="status" className="text-sm">그사이 예약이 바뀌었어요. 지금 예약 내용을 확인해 주세요.</p>}
                <dl className="grid gap-2 rounded-lg bg-neutral-weak p-3 text-sm sm:grid-cols-2">
                  <div><dt className="font-semibold">지금 예약</dt><dd>{targetText(current)}</dd></div>
                  {change && <div><dt className="font-semibold">새 예약</dt><dd>
                    {timeCheck && !chosenStart ? '날짜·시각을 골라 주세요.' : nextAt && whenText(nextAt)} · {next?.durationMin ?? change.durationMin ?? current.durationMin}분 · {nextMenu?.name ?? '메뉴 없음'}
                  </dd></div>}
                </dl>
                {change && !timeCheck && start !== 'custom' && <ActionButton variant="ghost" size="small" onClick={() => {
                  const at = nextAt ?? current.startAt;
                  setDate(shopDate(Date.parse(at)));
                  setTime(shopTime(at));
                  setStart('custom');
                }}>날짜·시각 고치기</ActionButton>}
                {change && !checkMenu && !editMenu && <ActionButton variant="ghost" size="small" onClick={() => setEditMenu(true)}>메뉴 고치기</ActionButton>}
                {timeCheck && <>
                  <Chip.RadioRoot aria-label="날짜·시각 고르기" value={start} onValueChange={setStart} className="flex flex-wrap gap-2">
                    {timeChoices.map((iso) => <Chip.RadioItem key={iso} value={iso} size="medium" variant="solid">
                      <RadioGroupItemHiddenInput /><Chip.Label>{whenText(iso)}</Chip.Label>
                    </Chip.RadioItem>)}
                    <Chip.RadioItem value="custom" size="medium" variant="solid"><RadioGroupItemHiddenInput /><Chip.Label>직접 고르기</Chip.Label></Chip.RadioItem>
                  </Chip.RadioRoot>
                </>}
                {start === 'custom' && <div className="grid gap-2 sm:grid-cols-2">
                    <DateField id={`change-date-${card.id}`} value={date} onChange={setDate} />
                    <TimeField id={`change-time-${card.id}`} value={time} options={all} inside={inside} onChange={setTime} phone={phone} />
                </div>}
                {(checkMenu || editMenu) && <section className="space-y-2">
                  <h3 className="text-sm font-semibold">{checkMenu ? '메뉴 확인' : '메뉴 고르기'}</h3>
                  {change?.menuText && <p className="text-sm">연락에 적힌 시술명: {change.menuText}</p>}
                  {!keepMenu && <MenuPick api={api} value={menuId} onChange={setMenuId} suggested={change?.menu?.id} />}
                  {checkMenu && !change?.menu && <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input type="checkbox" checked={keepMenu} onChange={(event) => { setKeepMenu(event.target.checked); setMenuId(''); }} />
                    기존 메뉴 유지
                  </label>}
                </section>}
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" checked={sendSms} onChange={(event) => setSendSms(event.target.checked)} /> {change ? '확정 문자 보내기' : '취소 문자 보내기'}
                </label>
                {nextAt && warnings.length > 0 && <ul className="text-sm">{warnings.map((warning) =>
                  <li key={warning.code}>{warningText(warning, { data: { appointments: [], blocks: [], businessHours: null }, startAt: nextAt })}</li>)}</ul>}
                {fresh && <p className="text-sm text-ink-soft">{confirmationSmsText(fresh.confirmationSms)}</p>}
              </>
            )}
        </fieldset>
        {ready && !cancelled && value === undefined && <p role="status" className="text-sm text-ink-soft">예약과 문자 발송 여부를 확인하고 있어요.</p>}
        {unexpected && <div role="status" className="text-sm">
          미리 보기를 불러오지 못했어요. <ActionButton variant="ghost" size="small" onClick={() => { setPreview(undefined); retryPreview((n) => n + 1); }}>다시 시도</ActionButton>
        </div>}
        {pending?.unknown ? <ActionButton variant="brandSolid" size="large" className="w-full" loading={pending.sending} onClick={onRetry}>다시 확인</ActionButton>
          : <div className="grid gap-2">
            {!cancelled && !needsDismiss && <ActionButton variant="brandSolid" size="large" disabled={!canAccept} loading={pending?.sending}
              onClick={() => canAccept && onAccept(request)}>{canReaccept ? '다시 수락' : '수락'}</ActionButton>}
            {!pending && <DismissCardButton onDismiss={(reason) => onDismiss(cardVersion, reason)} />}
          </div>}
      </div>
    </aside>
  );
}
