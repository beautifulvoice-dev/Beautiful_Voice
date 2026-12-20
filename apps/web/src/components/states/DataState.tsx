// 공통 "불러오는 중 / 데이터 없음 / 불러오기 실패" 상태 (P2-01, 분해표 C-10).
// 두 상태는 원장이 바로 구분할 수 있어야 한다 — 없음은 안내, 실패는 경고와 다시 시도. SEED ActionButton·역할 토큰(ADR-0008).
import { ActionButton } from '@seed-design/react';
import { CircleAlert, Inbox } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

interface EmptyStateProps {
  title: string;
  description?: string;
  /** 예: "고객 등록" 버튼 */
  action?: ReactNode;
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <section data-state="empty" className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <Inbox aria-hidden className="size-10 text-ink-subtle" />
      <h2 className="text-base font-semibold text-ink">{title}</h2>
      {description && <p className="text-sm text-ink-soft">{description}</p>}
      {action}
    </section>
  );
}

interface ErrorStateProps {
  title?: string;
  description?: string;
  onRetry?: () => void;
}

export function ErrorState({ title = '불러오지 못했어요', description = '인터넷 연결을 확인한 뒤 다시 시도해 주세요.', onRetry }: ErrorStateProps) {
  return (
    <section role="alert" data-state="error" className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <CircleAlert aria-hidden className="size-10 text-critical-text" />
      <h2 className="text-base font-semibold text-ink">{title}</h2>
      <p className="text-sm text-ink-soft">{description}</p>
      {onRetry && (
        <ActionButton variant="neutralWeak" size="medium" onClick={onRetry}>
          다시 시도
        </ActionButton>
      )}
    </section>
  );
}

/** 이보다 빨리 끝나면 로딩을 아무것도 그리지 않는다 — 짧게 번쩍이는 뼈대가 오히려 느려 보인다. */
export const LOADING_DELAY_MS = 300;

interface LoadingStateProps {
  /** 화면 읽기용 문구. 화면에는 글자 대신 뼈대가 보인다. */
  label?: string;
  /** list: 줄 목록 모양, calendar: 시간표 모양, line: 한 줄(작은 칸 안). */
  shape?: 'list' | 'calendar' | 'line';
}

export function LoadingState({ label = '불러오는 중…', shape = 'list' }: LoadingStateProps) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  const bar = 'rounded-md bg-neutral-weak motion-safe:animate-pulse';
  return (
    <div role="status" aria-busy="true" data-state="loading" className={shape === 'line' ? 'py-1' : 'px-4 py-6'}>
      <span className="sr-only">{label}</span>
      {shown && (
        <div aria-hidden data-testid="loading-skeleton" className="flex flex-col gap-3">
          {shape === 'line' && <div className={`${bar} h-4 w-2/3`} />}
          {shape === 'list' &&
            [0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="flex items-center gap-3">
                <div className={`${bar} size-9 rounded-full`} />
                <div className="flex flex-1 flex-col gap-1.5">
                  <div className={`${bar} h-3.5 w-1/3`} />
                  <div className={`${bar} h-3 w-1/2`} />
                </div>
              </div>
            ))}
          {shape === 'calendar' &&
            [0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="flex items-stretch gap-3 border-t border-line pt-3">
                <div className={`${bar} h-3 w-10`} />
                <div className={`${bar} h-12 flex-1 ${i % 2 ? 'opacity-50' : ''}`} />
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/** 직전에 본 값을 보이는 동안의 작은 표시: 새로 읽는 중, 또는 새로 읽기 실패(값이 최신이 아님) + 다시 불러오기. */
export function StaleNote({ refreshing, failed, onRetry }: { refreshing?: boolean; failed?: boolean; onRetry: () => void }) {
  if (failed) {
    return (
      <p role="alert" className="text-sm text-ink-soft">
        최신 내용을 불러오지 못했어요. 전에 본 내용이에요.{' '}
        <button type="button" className="font-bold underline" onClick={onRetry}>
          다시 불러오기
        </button>
      </p>
    );
  }
  return refreshing ? <p role="status" className="text-sm text-ink-soft">새로 불러오는 중…</p> : null;
}
