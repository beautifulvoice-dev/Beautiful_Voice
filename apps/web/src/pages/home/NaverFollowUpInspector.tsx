// 홈 네이버 후속 조치 카드. 확정 문자는 보류 중이다. 이유(reason)는 둘이다.
// - naver_time_mismatch(D-186): 원장이 요청 시각을 고쳐 수락해 네이버에는 손님이 요청한 시각이 남았다 — 두 시각을 견줘 보인다.
// - naver_apply_failed(D-178·D-179): 네이버에 확정하지 못했다(실패·미연결·쓰기 꺼짐) — 원장이 네이버에서 직접 확정한다. 예약 시각만 보인다.
// 원장이 네이버에서 시각을 맞춘 뒤 [네이버에서 확정했어요]를 누르면 그때 다시 판정해 한 통 보낸다(D-178과 같음).
// [치우기]는 보류 문자를 버린다. ASSUMPTION: 카드 안 설명·결과 문구는 정본에 없는 웹 초안이다(카본 리뷰 때 확인).
import { ActionButton, Badge } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { shortDate } from '@/features/calendar/bookingText';
import { shopDate, shopTime } from '@/features/calendar/model';
import { customerText, type CancelSmsResult, type NaverFollowUpCard } from '@/features/cards/api';
import { HttpError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { when } from './BookingInspector';

const KIND = <Badge.Root tone="neutral" variant="weak" size="medium"><Badge.Label>네이버</Badge.Label></Badge.Root>;
const at = (iso: string) => `${shortDate(shopDate(Date.parse(iso)))} ${shopTime(iso)}`;

/** 홈 목록의 네이버 후속 조치 카드 한 줄. */
export function NaverFollowUpRow({ card }: { card: NaverFollowUpCard }) {
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 text-sm">
        {KIND}
        <strong className="text-base">{customerText(card.customer)}</strong>
        <time dateTime={card.appointment.startAt} className="tabular-nums text-ink-soft">{when.format(new Date(card.appointment.startAt))}</time>
      </span>
      <span className="mt-1 block text-sm text-ink-soft">{card.summary}</span>
    </>
  );
}

function resultText(result: CancelSmsResult): string {
  if (result.outcome === 'skipped') {
    return result.reason === 'turned_off' ? '확인했어요. 확정 문자는 끄고 수락해서 보내지 않아요.' : '확인했어요. 확정 문자는 보낼 수 없어요. 손님에게 직접 알려 주세요.';
  }
  if (!result.scheduledFor) return '확정 문자를 보냈어요.';
  return `${shopDate(Date.parse(result.scheduledFor)) === shopDate(Date.now()) ? '오늘' : '내일'} 오전 8:00에 확정 문자를 보내요.`;
}

export function NaverFollowUpInspector({ card, confirm, report, onDismiss }: {
  card: NaverFollowUpCard;
  /** [네이버에서 확정했어요] 요청. 키는 여기서 쥔다 — 결과를 모르면(5xx·네트워크) 같은 키로 다시 보낸다. */
  confirm: (key: string) => Promise<CancelSmsResult>;
  report: (notice: { text: string; alert?: boolean }, close?: boolean) => void;
  /** [치우기] — 3초 실행 취소는 홈이 맡는다. 보류 문자는 버려진다. */
  onDismiss: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const retryKey = useRetryKey();
  const mismatch = card.reason === 'naver_time_mismatch';
  const [sending, setSending] = useState(false);

  async function accept() {
    setSending(true);
    try {
      const result = await confirm(retryKey.keyFor(`${card.id}:${card.cardVersion}`));
      retryKey.settle();
      report({ text: resultText(result) }, true);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) {
        report({ alert: true, text: '결과를 확인하지 못했어요. 다시 시도해 주세요.' });
        return;
      }
      retryKey.settle();
      report({ alert: true, text: error.details.reason === 'APPOINTMENT_NOT_SCHEDULED'
        ? '예약이 취소됐거나 되돌려졌어요. 카드를 치워 주세요.' : '이미 처리됐거나 바뀐 카드예요.' }, true);
    } finally { setSending(false); }
  }

  return (
    <aside ref={panel} tabIndex={-1} aria-label="네이버 후속 조치 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <p className="flex items-center gap-2">{KIND}<strong>{customerText(card.customer)}님</strong></p>
        <p className="break-keep text-sm font-semibold">{card.summary}</p>
        {mismatch ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-ink-soft">손님 요청</dt><dd><time dateTime={card.requestedStartAt} className="tabular-nums">{at(card.requestedStartAt)}</time></dd>
            <dt className="text-ink-soft">캘린더</dt><dd><time dateTime={card.appointment.startAt} className="tabular-nums">{at(card.appointment.startAt)}</time></dd>
          </dl>
        ) : (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-ink-soft">예약</dt><dd><time dateTime={card.appointment.startAt} className="tabular-nums">{at(card.appointment.startAt)}</time></dd>
          </dl>
        )}
        <p className="break-keep text-sm text-ink-soft">
          {/* ASSUMPTION: 반영 실패 안내 문구는 웹 초안(D-179). */}
          {mismatch ? '네이버에서 시각을 맞춰 확정한 뒤 눌러 주세요.' : '네이버에 확정하지 못했어요. 네이버에서 직접 확정한 뒤 눌러 주세요.'}
          {' '}{card.smsHeld ? '그때 확정 문자를 보내요.' : '확정 문자는 끄고 수락했어요.'}
        </p>
        <div className="grid gap-2">
          <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" loading={sending} onClick={() => void accept()}>네이버에서 확정했어요</ActionButton>
          {!sending && <ActionButton variant="ghost" size="medium" className="w-full" onClick={onDismiss}>치우기</ActionButton>}
        </div>
      </div>
    </aside>
  );
}
