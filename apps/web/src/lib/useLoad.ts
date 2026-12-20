// 화면 데이터 불러오기: 로딩 / 실패 / 성공을 나눠 돌려준다. 실패는 ErrorState, 빈 결과는 EmptyState로(CAL-8).
import { useCallback, useEffect, useRef, useState } from 'react';
import { readCache } from './readCache';

export type LoadState<T> =
  | { status: 'loading' }
  | { status: 'error' }
  /** refreshing: 기억해 둔 직전 결과를 보이며 새로 읽는 중. refreshFailed: 보이는 값이 최신이 아니다(다시 읽기 실패). */
  | { status: 'ok'; data: T; refreshFailed?: true; refreshing?: true };

/**
 * load가 바뀌면 다시 불러온다 — 호출 측은 useCallback으로 감싸서 넘긴다.
 *
 * reload()로 같은 데이터를 다시 불러올 때는 받아 둔 데이터를 그대로 보여 주다가 새 데이터로 바꾼다(#59 리뷰).
 * 로딩으로 되돌리면 화면이 깜빡이고, 그 아래 부품이 새로 만들어지면서 저장 결과 안내("이미 지워진 항목이에요" 등)가 사라진다.
 * load 자체가 바뀌면(다른 고객 등) 다른 데이터이므로 로딩부터 보인다.
 * cacheKey를 주면 그 키로 직전 결과를 기억해, 다음에 같은 키를 열 때 로딩 대신 그 값(refreshing)부터 보인다.
 * 그 새로 읽기가 실패하면 값은 두고 refreshFailed — 화면은 "최신이 아니다"를 함께 보인다(readCache, 쓰기 뒤에는 버린다).
 */
export function useLoad<T>(load: () => Promise<T>, keepDataOnReloadError = false, cacheKey?: string): {
  state: LoadState<T>; reload: () => void; isLoading: () => boolean;
} {
  const [state, setState] = useState<LoadState<T>>(() => {
    const hit = cacheKey === undefined ? undefined : readCache.get(cacheKey);
    return hit ? { status: 'ok', data: hit.value as T, refreshing: true } : { status: 'loading' };
  });
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef<typeof load | null>(null);
  // 지금 요청이 아직 안 끝났는가. 주기 갱신은 이걸 보고 건너뛴다 — 다시 부르면 앞 요청 결과를 버리게 된다.
  const inFlight = useRef(false);

  useEffect(() => {
    let alive = true;
    const sameData = loaded.current === load;
    loaded.current = load;
    const hit = cacheKey === undefined ? undefined : readCache.get(cacheKey);
    setState((s) => (sameData && s.status === 'ok' ? s : hit ? { status: 'ok', data: hit.value as T, refreshing: true } : { status: 'loading' }));
    const since = readCache.generation();
    inFlight.current = true;
    load().then(
      (data) => {
        if (cacheKey !== undefined) readCache.set(cacheKey, data, since);
        if (alive) { inFlight.current = false; setState({ status: 'ok', data }); }
      },
      () => {
        if (!alive) return;
        inFlight.current = false;
        setState((s) => s.status === 'ok' && (s.refreshing || s.refreshFailed || (sameData && keepDataOnReloadError))
          ? { status: 'ok', data: s.data, refreshFailed: true }
          : { status: 'error' });
      },
    );
    return () => {
      alive = false;
    };
  }, [load, attempt, keepDataOnReloadError, cacheKey]);

  const reload = useCallback(() => setAttempt((a) => a + 1), []);
  const isLoading = useCallback(() => inFlight.current, []);
  return { state, reload, isLoading };
}
