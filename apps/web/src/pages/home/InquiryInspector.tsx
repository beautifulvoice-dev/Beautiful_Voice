// 홈 문의 카드(F01) — 답장은 AI가 쓰지 않는다. 템플릿 둘 중 하나를 골라 복사하거나 문자 앱으로 연다(카본 12/06, 정본 M5-R10·부록 91.2).
// [문자 앱 열기]는 답장하러 간 것으로 보고 카드를 완료로 내린다(D-117). [복사]만 하면 남는다. 제품이 손님에게 직접 보내는 문자는 없다.
import { ActionButton, AlertDialog, Chip, Field, RadioGroupItemHiddenInput, TextField } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { channelText, customerText, type CardsApi, type InquiryCard } from '@/features/cards/api';
import { shopDate, shopTime } from '@/features/calendar/model';
import { useIsPhone } from '@/lib/useLayout';
import { CustomerDeclinedBadge, when } from './BookingInspector';
import type { DismissReason } from '@/features/cards/api';
import { CardEvidence } from './CardEvidence';
import { DismissCardButton } from './DismissCardButton';

type Reply = InquiryCard['suggestedReply'];
const SLOT = '{날짜·시간}';
export const REPLY_TEMPLATES: Record<Reply, { name: string; text: string }> = {
  available: { name: '됩니다', text: `네, ${SLOT} 가능합니다. 예약해 드릴까요?` },
  other_time: { name: '다른 시간', text: `죄송합니다, 그 시간은 어렵습니다. ${SLOT}은 어떠세요?` },
};
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];

/** 문자에 넣을 날짜·시간: "12월 9일(화) 오후 7시". */
export function replyDateText(iso: string): string {
  const day = shopDate(Date.parse(iso));
  const [h, m] = shopTime(iso).split(':').map(Number) as [number, number];
  const weekday = WEEKDAY[new Date(`${day}T00:00:00Z`).getUTCDay()];
  return `${Number(day.slice(5, 7))}월 ${Number(day.slice(8, 10))}일(${weekday}) ${h < 12 ? '오전' : '오후'} ${h % 12 || 12}시${m ? ` ${m}분` : ''}`;
}

export const smsHref = (phone: string, body: string) => `sms:${phone}?body=${encodeURIComponent(body)}`;

export function InquiryInspector({ card, api, onOpened, onDismiss }: {
  card: InquiryCard;
  api: Pick<CardsApi, 'evidence'>;
  /** 문자 앱을 열기 직전에 부른다 — 완료 요청은 홈이 보낸다. */
  onOpened: () => void;
  onDismiss: (reason?: DismissReason) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  // 물어본 시각이 없으면(취소·일반 문의) 답장을 미리 고르지 않는다 — "그 시간은 어렵습니다"가 잘못 나가지 않게(PM 확정 12/24).
  const [reply, setReply] = useState<Reply | null>(card.askedStartAt === null ? null : card.suggestedReply);
  // 손님이 말한 시각은 "됩니다"에만 미리 채운다. "다른 시간"은 원장이 적는다.
  const [slots, setSlots] = useState<Record<Reply, string>>({ available: card.askedStartAt ? replyDateText(card.askedStartAt) : '', other_time: '' });
  const [asking, setAsking] = useState<'copy' | 'open'>();
  const [notice, notify] = useState<string>();
  const slot = reply ? slots[reply].trim() : '';
  const body = reply ? REPLY_TEMPLATES[reply].text.replace(SLOT, slot || SLOT) : '';
  const phone = card.customer.phone;
  // ASSUMPTION: PC에는 sms: 주소를 열 앱이 없을 수 있다 — 열지 못했는데 완료로 내려가지 않게 [문자 앱 열기]는 휴대폰 폭에서만 둔다.
  // PC는 [복사]만(카드는 남고 [치우기]·후속 예약 대체로 내려간다, D-117).
  const canOpenSms = useIsPhone();

  async function copy() {
    setAsking(undefined);
    try {
      await navigator.clipboard.writeText(body);
      notify('답장을 복사했어요.');
    } catch {
      notify('복사하지 못했어요. 문구를 길게 눌러 복사해 주세요.');
    }
  }
  const open = () => {
    setAsking(undefined);
    if (!phone) return;
    // 완료 요청을 먼저 보내고(결과를 기다리지 않음 — 실패해도 문자 앱은 연다, D-117) 같은 누름 안에서 문자 앱을 연다.
    onOpened();
    window.location.href = smsHref(phone, body);
  };
  // 빈 칸이 남아 있으면 복사·열기 전에 한 번 알린다(D-83).
  const guard = (action: 'copy' | 'open') => (slot ? (action === 'copy' ? void copy() : open()) : setAsking(action));

  return (
    <aside ref={panel} tabIndex={-1} aria-label="문의 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm text-ink-soft">{customerText(card.customer)} · {channelText(card.channel)} · {when.format(new Date(card.receivedAt))} 받음</p>
        <p className="text-sm">{card.summary}</p>
        <CardEvidence cardId={card.id} load={api.evidence} />
        <CustomerDeclinedBadge card={card} />
        <Chip.RadioRoot aria-label="답장 템플릿" value={reply ?? ''} onValueChange={(value) => setReply(value as Reply)} className="flex gap-2">
          {(Object.keys(REPLY_TEMPLATES) as Reply[]).map((key) => (
            <Chip.RadioItem key={key} value={key} variant="solid" size="medium">
              <RadioGroupItemHiddenInput /><Chip.Label>{REPLY_TEMPLATES[key].name}</Chip.Label>
            </Chip.RadioItem>
          ))}
        </Chip.RadioRoot>
        {/* "됩니다" 추천은 캘린더 예약만 본 판정이다 — 원장이 그대로 믿지 않게 밝힌다(v2.6.2 AC-WEB-19). */}
        {card.askedStartAt !== null && card.suggestedReply === 'available' && <p className="text-sm text-ink-soft">캘린더에 등록된 예약만 보고 판단했어요.</p>}
        {reply ? <>
          <Field.Root>
            <Field.Header><Field.Label>날짜·시간</Field.Label></Field.Header>
            <TextField.Root size="large">
              <TextField.Input value={slots[reply]} placeholder="예: 12월 9일(화) 오후 3시" onChange={(event) => setSlots((s) => ({ ...s, [reply]: event.target.value }))} />
            </TextField.Root>
          </Field.Root>
          <p aria-label="답장 미리 보기" className="whitespace-pre-wrap rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm leading-relaxed">{body}</p>
        </> : <p className="text-sm text-ink-soft">답장을 고르면 문구가 보여요.</p>}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        <div className={canOpenSms ? 'grid grid-cols-2 gap-2' : 'grid'}>
          <ActionButton variant={canOpenSms ? 'neutralWeak' : 'brandSolid'} size="large" disabled={!reply} onClick={() => guard('copy')}>복사</ActionButton>
          {canOpenSms && <ActionButton variant="brandSolid" size="large" disabled={!phone || !reply} onClick={() => guard('open')}>문자 앱 열기</ActionButton>}
        </div>
        {canOpenSms && !phone && <p className="text-sm text-ink-soft">번호가 없어 문자 앱을 열 수 없어요.</p>}
        <DismissCardButton onDismiss={onDismiss} />
        <AlertDialog.Root open={asking !== undefined} onOpenChange={(next) => !next && setAsking(undefined)}>
          <AlertDialog.Backdrop />
          <AlertDialog.Positioner>
            <AlertDialog.Content>
              <AlertDialog.Header>
                <ConfirmTitle>날짜·시간이 비어 있어요</ConfirmTitle>
                <AlertDialog.Description>채우지 않으면 {SLOT} 자리가 그대로 들어가요.</AlertDialog.Description>
              </AlertDialog.Header>
              <AlertDialog.Footer className="gap-[5px]">
                <AlertDialog.Action asChild><ActionButton variant="neutralWeak" size="large" flexGrow={1}>채우기</ActionButton></AlertDialog.Action>
                <ActionButton variant="brandSolid" size="large" flexGrow={1} onClick={() => (asking === 'copy' ? void copy() : open())}>
                  {asking === 'copy' ? '그대로 복사' : '그대로 열기'}
                </ActionButton>
              </AlertDialog.Footer>
            </AlertDialog.Content>
          </AlertDialog.Positioner>
        </AlertDialog.Root>
      </div>
    </aside>
  );
}
