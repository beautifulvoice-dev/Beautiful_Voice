// "전달받은 문의"(PM 확정 12/24) — 대표 번호에서 누군가 손님 말을 옮겨 적어 보낸 문자. 보낸 사람은 손님이 아니다.
// 원문을 보고 원장이 손님을 찾아 직접 처리한다. 답장 초안·복사·문자 앱 열기는 두지 않는다. ASSUMPTION: 안내 문구는 웹 초안이다.
import { useEffect, useRef } from 'react';
import { channelText, type CardsApi, type DismissReason, type InquiryCard } from '@/features/cards/api';
import { whenText } from './BookingInspector';
import { CardEvidence } from './CardEvidence';
import { DismissCardButton } from './DismissCardButton';

export function RelayedInquiryInspector({ card, api, onDismiss }: {
  card: InquiryCard;
  api: Pick<CardsApi, 'evidence'>;
  onDismiss: (reason?: DismissReason) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  return (
    <aside ref={panel} tabIndex={-1} aria-label="전달받은 문의 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">전달받은 문의</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm text-ink-soft">손님 미지정 · {channelText(card.channel)} · {whenText(card.receivedAt)} 받음</p>
        <p className="text-sm">{card.summary}</p>
        <CardEvidence cardId={card.id} load={api.evidence} />
        <p className="text-sm">매장 대표 번호에서 전해 온 문자예요. 원문을 보고 손님을 찾아 직접 처리해 주세요. 예약은 바뀌지 않았고 문자도 보내지 않았어요.</p>
        <DismissCardButton onDismiss={onDismiss} />
      </div>
    </aside>
  );
}
