// 홈 취소 문자 카드(D-143·D-144, M7-F13) — 되돌린 예약의 손님이 문자를 이미 받았을 때, 원장이 갈 취소 문자를 보고 [수락]해야 한 통 나간다.
// 문구는 서버가 만든 것을 보여 주기만 한다. 예약 시각이 지나면 카드는 알림 없이 목록에서 빠진다(D-144).
// ASSUMPTION(D-143): 카드 안 설명과 결과 문구는 정본에 없는 웹 초안이다(카본 리뷰 때 확인).
import { ActionButton, Badge } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { shortDate } from '@/features/calendar/bookingText';
import { shopDate, shopTime } from '@/features/calendar/model';
import { customerText, type CancelSmsCard, type CancelSmsResult } from '@/features/cards/api';
import { HttpError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { when } from './BookingInspector';

const KIND = <Badge.Root tone="neutral" variant="weak" size="medium"><Badge.Label>취소 문자</Badge.Label></Badge.Root>;

/** 홈 목록의 취소 문자 카드 한 줄. */
export function CancelSmsRow({ card }: { card: CancelSmsCard }) {
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 text-sm">
        {KIND}
        <strong className="text-base">{customerText(card.customer)}</strong>
        <time dateTime={card.appointment.startAt} className="tabular-nums text-ink-soft">{when.format(new Date(card.appointment.startAt))}</time>
      </span>
      <span className="mt-1 block text-sm text-ink-soft">취소 문자 보낼까요?</span>
    </>
  );
}

/** 밤 안내는 사후 문자(D-139)와 같은 말로 한다 — 오늘·내일은 서버가 준 예정 시각으로 가른다. */
function resultText(result: CancelSmsResult): string {
  if (result.outcome === 'skipped') {
    return result.reason === 'original_not_sent' ? '손님에게 나간 문자가 없어서 취소 문자는 보내지 않았어요.'
      : '취소 문자를 보낼 수 없어요. 손님에게 직접 알려 주세요.';
  }
  if (!result.scheduledFor) return '취소 문자를 보냈어요.';
  return `${shopDate(Date.parse(result.scheduledFor)) === shopDate(Date.now()) ? '오늘' : '내일'} 오전 8:00에 취소 문자를 보내요.`;
}

export function CancelSmsInspector({ card, resolve, report, onDismiss }: {
  card: CancelSmsCard;
  /** [수락] 요청. 키는 여기서 쥔다 — 결과를 모르면(5xx·네트워크) 같은 키로 다시 보낸다. */
  resolve: (key: string) => Promise<CancelSmsResult>;
  /** 결과 안내. close면 홈이 상세를 닫고 목록을 다시 읽는다. */
  report: (notice: { text: string; alert?: boolean }, close?: boolean) => void;
  /** [치우기] — 3초 실행 취소는 홈이 맡는다(S3-R3). 아무것도 나가지 않는다. */
  onDismiss: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const retryKey = useRetryKey();
  const [sending, setSending] = useState(false);

  async function accept() {
    setSending(true);
    try {
      const result = await resolve(retryKey.keyFor(`${card.id}:${card.cardVersion}`));
      retryKey.settle();
      report({ text: resultText(result) }, true);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) {
        report({ alert: true, text: '수락 결과를 확인하지 못했어요. 다시 시도해 주세요.' });
        return;
      }
      retryKey.settle();
      // 만료는 409 CARD_EXPIRED. 보낼 수 없게 된 경우(번호 없음·수신 거부 등)는 200 skipped로 오고, 422는 본문 오류뿐이다.
      report({ alert: true, text: error.code === 'CARD_EXPIRED' ? '이미 지난 예약이에요.'
        : error.status === 422 ? '문자를 보낼 수 없어요. 손님에게 직접 알려 주세요.' : '이미 처리됐거나 바뀐 카드예요.' }, true);
    } finally { setSending(false); }
  }

  const startAt = card.appointment.startAt;
  return (
    <aside ref={panel} tabIndex={-1} aria-label="취소 문자 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <p className="flex items-center gap-2">{KIND}<strong>{customerText(card.customer)}님</strong></p>
        <p className="break-keep text-sm">
          <time dateTime={startAt} className="tabular-nums">{shortDate(shopDate(Date.parse(startAt)))} {shopTime(startAt)}</time> 예약을 되돌렸어요.<br />
          확정 문자나 예약 안내 문자가 이미 나갔어요. 취소 문자를 보낼까요?
        </p>
        <section className="space-y-2">
          <h3 id={`cancel-sms-${card.id}`} className="text-sm font-semibold">보낼 문자</h3>
          <p aria-labelledby={`cancel-sms-${card.id}`} className="whitespace-pre-wrap break-keep rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm leading-relaxed">{card.smsText}</p>
        </section>
        <div className="grid gap-2">
          <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" loading={sending} onClick={() => void accept()}>수락</ActionButton>
          {!sending && <ActionButton variant="ghost" size="medium" className="w-full" onClick={onDismiss}>치우기</ActionButton>}
        </div>
      </div>
    </aside>
  );
}
