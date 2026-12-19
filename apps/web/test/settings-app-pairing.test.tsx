// 폰 앱 연결 코드(#297 가1): 누르면 POST /api/auth/app-pairing-codes, 코드를 네 자리씩 보이고, 실패하면 오류를 보인다. 데이터는 합성(절대 규칙 8).
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemorySettingsApi, SettingsApiProvider } from '@/features/settings/api';
import { spacedCode } from '@/pages/settings/AppPairingPage';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

function renderPage(response: () => Promise<Response>, session: { shopId: string; consent?: { version: string; text: string } } = { shopId: 'shop-1' }, path = '/settings/app-pairing') {
  // 연결 코드 주소만 응답을 돌려준다(다른 요청은 빈 성공).
  const fetchMock = vi.fn<(input: string, init: RequestInit) => Promise<Response>>((input) =>
    input === '/api/auth/app-pairing-codes' ? response() : Promise.resolve(Response.json({})));
  vi.stubGlobal('fetch', fetchMock);
  setTestWidth(1280);
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => session}>
      <SettingsApiProvider value={createMemorySettingsApi()}>
        <RouterProvider router={router} />
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
  return { fetchMock };
}

const code = (value: string) => async () =>
  Response.json({ success: true, data: { appPairingCode: { code: value, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() } }, error: null }, { status: 201 });
const pairingCalls = (fetchMock: ReturnType<typeof renderPage>['fetchMock']) =>
  fetchMock.mock.calls.filter(([url]) => url === '/api/auth/app-pairing-codes');

afterEach(() => vi.unstubAllGlobals());

describe('설정 > 폰 앱 연결', () => {
  it('설정 목록에 폰 앱 연결 항목이 있다', async () => {
    renderPage(code('12345678'));
    const nav = await screen.findByTestId('settings-nav');
    expect(within(nav).getByRole('link', { name: /폰 앱 연결/ })).toHaveAttribute('href', '/settings/app-pairing');
  });

  it('누르면 코드를 만들어 네 자리씩 보이고, 다시 누르면 새 코드로 바꾼다', async () => {
    let n = 0;
    const { fetchMock } = renderPage(() => code(n++ === 0 ? '01234567' : '76543210')());
    await userEvent.click(await screen.findByRole('button', { name: '앱 연결 코드 만들기' }));
    expect(await screen.findByTestId('pairing-code')).toHaveTextContent('0123 4567');
    expect(screen.getByText(/10분 남음/)).toBeInTheDocument();
    const [[, init]] = pairingCalls(fetchMock);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get('Idempotency-Key')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '새 코드 만들기' }));
    expect(await screen.findByTestId('pairing-code')).toHaveTextContent('7654 3210');
    expect(pairingCalls(fetchMock)).toHaveLength(2);
  });

  it('실패하면 코드를 보이지 않고 다시 누르게 한다', async () => {
    renderPage(async () => Response.json({ success: false, data: null, error: { code: 'FORBIDDEN', message: 'x', details: {} } }, { status: 403 }));
    await userEvent.click(await screen.findByRole('button', { name: '앱 연결 코드 만들기' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('코드를 만들지 못했어요');
    expect(screen.queryByTestId('pairing-code')).toBeNull();
    expect(screen.getByRole('button', { name: '앱 연결 코드 만들기' })).toBeEnabled();
  });

  it('동의 전에도 연결 코드를 만들 수 있다(D-131) — 매장 화면은 열지 않는다', async () => {
    const consent = { version: 'v1', text: '합성 동의 문구' };
    renderPage(code('11112222'), { shopId: 'shop-1', consent }, '/');
    await userEvent.click(await screen.findByRole('link', { name: /폰 앱에서 동의할게요/ }));
    await userEvent.click(await screen.findByRole('button', { name: '앱 연결 코드 만들기' }));
    expect(await screen.findByTestId('pairing-code')).toHaveTextContent('1111 2222');
    expect(screen.queryByTestId('settings-nav')).toBeNull();
    expect(screen.queryByRole('link', { name: '‹ 설정' })).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: '이용 동의로 돌아가기' }));
    expect(await screen.findByText('합성 동의 문구')).toBeInTheDocument();
  });

  it('여덟 자리만 네 자리씩 띄운다', () => {
    expect(spacedCode('00000001')).toBe('0000 0001');
    expect(spacedCode('123')).toBe('123');
  });
});
