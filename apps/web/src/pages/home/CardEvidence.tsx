// 카드의 근거가 된 연락 원문(PM 확정 12/24) — 요약만 보고 답장·수락하지 않게 문자 원문, 통화는 받아쓴 글을 온 순서로 보인다.
// 목록에는 원문을 싣지 않고 상세를 열 때만 읽는다. 읽지 못해도 카드는 그대로 쓸 수 있다.
import { ActionButton } from '@seed-design/react';
import { useCallback } from 'react';
import { channelText, type CardsApi } from '@/features/cards/api';
import { useLoad } from '@/lib/useLoad';
import { whenText } from './BookingInspector';

export function CardEvidence({ cardId, load }: { cardId: string; load: CardsApi['evidence'] }) {
  const { state, reload } = useLoad(useCallback(() => load(cardId), [load, cardId]));
  return (
    <section aria-label="받은 원문" className="space-y-2">
      <h3 className="text-sm font-semibold">받은 원문</h3>
      {state.status === 'loading' && <p role="status" className="text-sm text-ink-soft">원문을 불러오는 중이에요.</p>}
      {state.status === 'error' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p role="alert">원문을 불러오지 못했어요.</p>
          <ActionButton variant="neutralWeak" size="small" onClick={reload}>원문 다시 불러오기</ActionButton>
        </div>
      )}
      {state.status === 'ok' && (state.data.length === 0 ? <p className="text-sm text-ink-soft">{NO_TEXT}</p> : (
        <ol className="space-y-2">
          {state.data.map(({ id, channel, direction, occurredAt, text }) => (
            <li key={id} className="rounded-lg border border-line px-3 py-2 text-sm">
              <p className="text-ink-soft">{channelText(channel)} · <time dateTime={occurredAt} className="tabular-nums">{whenText(occurredAt)}</time> {direction === 'outbound' ? '내가 보냄' : '받음'}</p>
              {text === null ? <p className="mt-1 text-ink-soft">{NO_TEXT}</p>
                // 긴 통화는 상자 안에서 넘겨 본다 — 답장·수락 버튼이 멀리 밀리지 않게. tabIndex는 키보드로도 넘겨 보려고.
                : <p tabIndex={0} className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">{text}</p>}
            </li>
          ))}
        </ol>
      ))}
    </section>
  );
}

const NO_TEXT = '남아 있는 원문이 없어요. 위 글은 요약이에요.';
