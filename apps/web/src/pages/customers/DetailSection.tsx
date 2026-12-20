// 고객 상세 칸(디자인 D-1, 설계 2026-11-29 고객 2단 배치): 카드 여러 개 대신 흰 시트 하나 안에서 1px 선으로 나눈다.
// 칸 머리는 연한 표면 한 줄(제목 + 오른쪽 동작), 아래 내용. 시안 03-customers-wallet(지갑 → 기록 사항).
import type { ReactNode } from 'react';

export function DetailSection({ title, count, aside, action, emphasis = false, children }: {
  title: string;
  /** 제목 바로 옆 강조 글자(예: 기록 사항 "2건", 시안 .notes-showcase-head). */
  count?: ReactNode;
  /** 머리 오른쪽 흐린 글자(예: "다가오는 0 · 지난 1"). */
  aside?: ReactNode;
  /** 머리 오른쪽 동작(예: "+ 추가"). */
  action?: ReactNode;
  /** 강조 칸(기록 사항, 정본 M6-R12): 머리 띠를 연보라 표면으로 — 다른 칸(연회색)과 구별. */
  emphasis?: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="border-t border-line first:border-t-0">
      <div className={`flex min-h-11 items-center justify-between gap-2 px-4 py-2 ${emphasis ? 'bg-brand-weak' : 'bg-neutral-weak'}`}>
        <div className="flex items-baseline gap-2">
          <h2 className="text-base font-semibold text-ink">{title}</h2>
          {count && <span className="text-sm font-semibold text-brand-text tabular-nums">{count}</span>}
        </div>
        {aside && <span className="text-sm text-ink-soft">{aside}</span>}
        {action}
      </div>
      <div className="border-t border-line px-4 py-3">{children}</div>
    </section>
  );
}
