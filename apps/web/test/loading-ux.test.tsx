// 체감 로딩(12/21): 300ms 안이면 뼈대를 그리지 않고, 이미 본 조회는 먼저 보이고, 쓰기 뒤에는 기억을 버린다.
import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOADING_DELAY_MS, LoadingState } from '@/components/states/DataState';
import { createHttp } from '@/lib/http';
import { readCache } from '@/lib/readCache';
import { useLoad } from '@/lib/useLoad';

function manual<T>() {
  const pending: { resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const load = () => new Promise<T>((resolve, reject) => pending.push({ resolve, reject }));
  return { load, last: () => pending[pending.length - 1]! };
}

describe('LoadingState', () => {
  afterEach(() => vi.useRealTimers());

  it('300ms 안에는 뼈대를 그리지 않고, 넘으면 그린다. 화면 읽기용 문구는 처음부터 있다', () => {
    vi.useFakeTimers();
    render(<LoadingState />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('불러오는 중…');
    expect(screen.queryByTestId('loading-skeleton')).toBeNull();
    act(() => vi.advanceTimersByTime(LOADING_DELAY_MS - 1));
    expect(screen.queryByTestId('loading-skeleton')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('loading-skeleton')).toBeInTheDocument();
  });
});

describe('useLoad cacheKey', () => {
  it('같은 키를 다시 열면 기억한 값을 먼저(refreshing) 보이고, 새 값이 오면 바꾼다', async () => {
    const first = manual<string>();
    const a = renderHook(() => useLoad(first.load, false, 'k'));
    await act(async () => first.last().resolve('처음'));
    a.unmount();

    const second = manual<string>();
    const b = renderHook(() => useLoad(second.load, false, 'k'));
    expect(b.result.current.state).toEqual({ status: 'ok', data: '처음', refreshing: true });
    await act(async () => second.last().resolve('새것'));
    expect(b.result.current.state).toEqual({ status: 'ok', data: '새것' });
  });

  it('새로 읽기가 실패하면 기억한 값은 두고 refreshFailed — 다시 시도도 실패하면 그대로', async () => {
    const first = manual<string>();
    renderHook(() => useLoad(first.load, false, 'k')).unmount();
    await act(async () => first.last().resolve('처음'));

    const second = manual<string>();
    const { result } = renderHook(() => useLoad(second.load, false, 'k'));
    await act(async () => second.last().reject(new Error('x')));
    expect(result.current.state).toEqual({ status: 'ok', data: '처음', refreshFailed: true });
    act(() => result.current.reload());
    await act(async () => second.last().reject(new Error('x')));
    expect(result.current.state).toEqual({ status: 'ok', data: '처음', refreshFailed: true });
  });

  it('기억한 값이 없을 때 실패하면 그냥 실패', async () => {
    const m = manual<string>();
    const { result } = renderHook(() => useLoad(m.load, false, 'k'));
    expect(result.current.state).toEqual({ status: 'loading' });
    await act(async () => m.last().reject(new Error('x')));
    expect(result.current.state).toEqual({ status: 'error' });
  });
});

describe('readCache 무효화', () => {
  const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

  it('쓰기 요청(성공·실패 모두)이 나가면 기억을 버린다', async () => {
    const http = createHttp(async () => ok());
    readCache.set('customers:list:active:', ['고객'], readCache.generation());
    await http.get('/api/customers');
    expect(readCache.get('customers:list:active:')).toBeDefined(); // 읽기는 그대로
    await http.send('POST', '/api/appointments', { body: {} });
    expect(readCache.get('customers:list:active:')).toBeUndefined();

    readCache.set('k', 1, readCache.generation());
    const failing = createHttp(async () => new Response('{"code":"X"}', { status: 500 }));
    await expect(failing.send('PATCH', '/api/x', { body: {} })).rejects.toThrow();
    expect(readCache.get('k')).toBeUndefined();
  });

  it('쓰기 전에 시작한 조회가 쓰기 뒤에 끝나면 그 값은 기억하지 않는다', async () => {
    const http = createHttp(async () => ok());
    const m = manual<string>();
    renderHook(() => useLoad(m.load, false, 'k'));
    await http.send('POST', '/api/wallet', { body: {} });
    await act(async () => m.last().resolve('쓰기 전 값'));
    expect(readCache.get('k')).toBeUndefined();
  });
});
