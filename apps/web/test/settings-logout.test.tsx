// 로그아웃·모든 기기 로그아웃(ST-M2-34): 성공하면 /login, 실패하면 오류를 보이고 그대로 둔다. 데이터는 합성(절대 규칙 8).
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemorySettingsApi, SettingsApiProvider } from '@/features/settings/api';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

function renderLogout(response: () => Promise<Response>) {
  const fetchMock = vi.fn<(input: string, init: RequestInit) => Promise<Response>>(() => response());
  vi.stubGlobal('fetch', fetchMock);
  setTestWidth(1280);
  const router = createMemoryRouter(routes, { initialEntries: ['/settings/logout'] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={createMemorySettingsApi()}>
        <RouterProvider router={router} />
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
  return { router, fetchMock };
}

const ok = (revoked: string) => async () => Response.json({ ok: true, revoked, revokedAll: revoked === 'all' });
const sentBody = (fetchMock: ReturnType<typeof renderLogout>['fetchMock']) => {
  const calls = fetchMock.mock.calls.filter(([url]) => url === '/api/auth/logout');
  expect(calls).toHaveLength(1);
  const [url, init] = calls[0]!;
  return { url, method: init.method, body: JSON.parse(String(init.body)) as unknown };
};

afterEach(() => vi.unstubAllGlobals());

describe('설정 > 로그아웃', () => {
  it('설정 목록에 로그아웃 항목이 있다', async () => {
    renderLogout(ok('current'));
    const nav = await screen.findByTestId('settings-nav');
    expect(within(nav).getByRole('link', { name: '로그아웃' })).toHaveAttribute('href', '/settings/logout');
  });

  it('[로그아웃]은 이 브라우저만 끊고 /login으로 간다', async () => {
    const { router, fetchMock } = renderLogout(ok('current'));
    await userEvent.click(await screen.findByRole('button', { name: '로그아웃' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(sentBody(fetchMock)).toEqual({ url: '/api/auth/logout', method: 'POST', body: { scope: 'current' } });
  });

  it('[모든 기기 로그아웃]은 확인 창을 띄우고, 그만두면 요청하지 않는다', async () => {
    const { router, fetchMock } = renderLogout(ok('all'));
    await userEvent.click(await screen.findByRole('button', { name: '모든 기기 로그아웃' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('모든 기기에서 로그아웃할까요?');
    expect(dialog).toHaveTextContent('폰 앱도 다시 로그인해야 해요.');
    await userEvent.click(within(dialog).getByRole('button', { name: '그만두기' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/auth/logout')).toBe(false);
    expect(router.state.location.pathname).toBe('/settings/logout');
  });

  it('확인 창에서 [모두 로그아웃]을 누르면 scope:all을 보내고 /login으로 간다', async () => {
    const { router, fetchMock } = renderLogout(ok('all'));
    await userEvent.click(await screen.findByRole('button', { name: '모든 기기 로그아웃' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '모두 로그아웃' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(sentBody(fetchMock)).toEqual({ url: '/api/auth/logout', method: 'POST', body: { scope: 'all' } });
  });

  it('서버가 거절하면(403) 오류를 보이고 화면에 그대로 둔다', async () => {
    const { router } = renderLogout(async () => Response.json({ code: 'INVALID_ORIGIN', message: '허용되지 않은 요청입니다.' }, { status: 403 }));
    await userEvent.click(await screen.findByRole('button', { name: '모든 기기 로그아웃' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '모두 로그아웃' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('로그아웃하지 못했어요. 다시 시도해 주세요.');
    expect(router.state.location.pathname).toBe('/settings/logout');
    expect(screen.getByRole('button', { name: '로그아웃' })).toBeEnabled();
  });

  it('연결이 끊기면 오류를 보이고 화면에 그대로 둔다', async () => {
    const { router } = renderLogout(async () => { throw new TypeError('Failed to fetch'); });
    await userEvent.click(await screen.findByRole('button', { name: '로그아웃' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('로그아웃하지 못했어요.');
    expect(router.state.location.pathname).toBe('/settings/logout');
  });
});
