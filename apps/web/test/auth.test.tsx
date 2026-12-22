// C-10 로그인 화면 (U-1·U-2): 로그인 안 했으면 로그인 화면, 했으면 매장 화면. 데이터는 합성.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSession, SessionLoaderProvider, type SessionLoader } from '@/features/auth/session';
import { createHttp, HttpError } from '@/lib/http';
import { routes } from '@/routes';

function renderAt(path: string, loader: SessionLoader) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={loader}>
      <RouterProvider router={router} />
    </SessionLoaderProvider>,
  );
  return router;
}

describe('로그인 확인', () => {
  it('로그인하지 않았으면 로그인 화면으로 보낸다', async () => {
    const router = renderAt('/customers', async () => null);
    const button = await screen.findByRole('link', { name: '카카오 로그인' });
    expect(router.state.location.pathname).toBe('/login');
    expect(button).toHaveAttribute('href', '/api/auth/kakao/start');
    expect(screen.queryByRole('navigation', { name: '주 메뉴' })).not.toBeInTheDocument();
  });

  it('카카오 로그인이 거절돼 돌아오면 코드별 안내를 보여 준다(#191 리뷰)', async () => {
    renderAt('/login?error=OWNER_INVITE_EXPIRED', async () => null);
    expect(await screen.findByRole('alert')).toHaveTextContent('초대 링크 기한이 지났어요. 새 링크를 받아 주세요.');
    expect(screen.getByRole('link', { name: '카카오 로그인' })).toBeInTheDocument();
  });

  it('모르는 오류 코드는 주소 글자를 그대로 보이지 않고 공통 문구만, 오류가 없으면 안내도 없다', async () => {
    renderAt('/login?error=%3Cb%3E%EC%95%85%EC%84%B1%3C%2Fb%3E', async () => null);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('로그인하지 못했어요. 다시 시도해 주세요.');
    expect(alert).not.toHaveTextContent('악성');
  });

  it('오류 없이 열면 안내가 없다', async () => {
    renderAt('/login', async () => null);
    await screen.findByRole('link', { name: '카카오 로그인' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('로그인했으면 원래 화면을 보여 준다', async () => {
    const router = renderAt('/customers', async () => ({ shopId: 'shop-1' }));
    expect(await screen.findByRole('navigation', { name: '주 메뉴' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/customers');
  });

  it('로그인 확인에 실패하면 로그인 화면이 아니라 다시 시도를 보여 준다', async () => {
    let fail = true;
    const router = renderAt('/calendar', async () => {
      if (fail) throw new Error('offline');
      return { shopId: 'shop-1' };
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('불러오지 못했어요');
    expect(router.state.location.pathname).toBe('/calendar');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('navigation', { name: '주 메뉴' })).toBeInTheDocument();
  });
});

describe('쓰는 도중 로그인이 끝나면 로그인 화면으로 (12/07 멘토 피드백, M2-R10)', () => {
  const unauthorized = () => new Response(JSON.stringify({ code: 'UNAUTHENTICATED', message: '다시 로그인해 주세요.', details: {} }), { status: 401 });

  /** 탭으로 돌아온 신호. 메뉴가 그려진 직후에는 신호를 듣는 effect가 아직 안 돌았을 수 있어, 먼저 밀린 effect를 돌린다. */
  const returnToTab = async () => {
    await act(async () => {});
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };

  it('어느 API든 401을 받으면 /login?error=UNAUTHENTICATED로 보내고, 호출한 쪽에는 그대로 HttpError를 던진다', async () => {
    const router = renderAt('/customers', async () => ({ shopId: 'shop-1' }));
    await screen.findByRole('navigation', { name: '주 메뉴' });
    const http = createHttp(async () => unauthorized());
    let caught: unknown;
    await act(async () => { caught = await http.get('/api/customers').catch((e: unknown) => e); });
    expect(caught).toBeInstanceOf(HttpError);
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.search).toBe('?error=UNAUTHENTICATED');
    expect(await screen.findByRole('alert')).toHaveTextContent('다시 로그인해 주세요.');
  });

  it('401이 아닌 실패(403·500)는 화면에 그대로 둔다', async () => {
    const router = renderAt('/customers', async () => ({ shopId: 'shop-1' }));
    await screen.findByRole('navigation', { name: '주 메뉴' });
    for (const status of [403, 500]) {
      const http = createHttp(async () => new Response(JSON.stringify({ code: 'X', message: '', details: {} }), { status }));
      await act(async () => { await http.get('/api/customers').catch(() => undefined); });
    }
    expect(router.state.location.pathname).toBe('/customers');
  });

  it('탭으로 돌아왔을 때 다시 확인해 세션이 끊겼으면(다른 기기에서 모든 기기 로그아웃 등) 로그인 화면으로 보낸다', async () => {
    let signedIn = true;
    const router = renderAt('/calendar', async () => (signedIn ? { shopId: 'shop-1' } : null));
    await screen.findByRole('navigation', { name: '주 메뉴' });
    signedIn = false;
    await returnToTab();
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.search).toBe('?error=UNAUTHENTICATED');
  });

  it('탭으로 돌아와 다시 확인하다 연결이 실패하면 화면을 그대로 둔다', async () => {
    let calls = 0;
    const router = renderAt('/calendar', async () => {
      calls += 1;
      if (calls > 1) throw new Error('offline');
      return { shopId: 'shop-1' };
    });
    await screen.findByRole('navigation', { name: '주 메뉴' });
    await returnToTab();
    await waitFor(() => expect(calls).toBe(2));
    expect(router.state.location.pathname).toBe('/calendar');
    expect(screen.getByRole('navigation', { name: '주 메뉴' })).toBeInTheDocument();
  });

  it('로그인 화면에서는 401이 와도 다시 보내지 않는다(걸어 둔 처리를 푼다)', async () => {
    const router = renderAt('/login', async () => null);
    await screen.findByRole('link', { name: '카카오 로그인' });
    const http = createHttp(async () => unauthorized());
    await act(async () => { await http.get('/api/customers').catch(() => undefined); });
    expect(router.state.location.search).toBe('');
  });
});

describe('fetchSession — /api/auth/session 응답 해석', () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it('200이면 매장 ID', async () => {
    respond(200, { shopId: '00000000-0000-4000-8000-000000000001' });
    expect(await fetchSession()).toEqual({ shopId: '00000000-0000-4000-8000-000000000001' });
  });

  it('401이면 로그인 안 됨', async () => {
    respond(401, { code: 'UNAUTHENTICATED', message: '', details: {} });
    expect(await fetchSession()).toBeNull();
  });

  it('503 등 다른 오류는 실패로 알린다', async () => {
    respond(503, { code: 'AUTH_UNAVAILABLE', message: '', details: {} });
    await expect(fetchSession()).rejects.toThrow();
  });

  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const respondEnvelope = (status: number, body: unknown) => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': ENVELOPE } }));
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  };

  it('공통 응답을 요청하고 data.session을 읽는다 — 동의 문구도 그대로', async () => {
    const session = { shopId: '00000000-0000-4000-8000-000000000001', consent: { version: 'v1', text: '합성 동의 문구' } };
    const fetcher = respondEnvelope(200, { success: true, data: { session }, error: null });
    expect(await fetchSession()).toEqual(session);
    expect(new Headers(fetcher.mock.calls[0]![1]!.headers).get('Accept')).toBe(`${ENVELOPE}, application/json;q=0.9`);
  });

  it('공통 응답의 401도 로그인 안 됨이다', async () => {
    respondEnvelope(401, { success: false, data: null, error: { code: 'UNAUTHENTICATED', message: '', details: {} } });
    expect(await fetchSession()).toBeNull();
  });

  it('응답 모양이 계약과 다르면(매장 ID 없음) 로그인 안 됨이 아니라 실패로 알린다 — 로그인 화면으로 보내지 않는다', async () => {
    respondEnvelope(200, { success: true, data: { shop: {} }, error: null });
    await expect(fetchSession()).rejects.toThrow();
    respond(200, { ok: true });
    await expect(fetchSession()).rejects.toThrow();
  });
});
