// 고객 화면 2단 배치(BEA-232, 설계 2026-11-29 L1~L4): 768px 이상은 왼쪽 목록 | 오른쪽 상세, 폰은 지금처럼 넘어감.
// 폰·웹은 CSS로만 바꾼다(설정 화면 #78과 같은 방식) — jsdom은 CSS를 계산하지 않아 클래스로 확인한다. 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider } from '@/features/customers/api';
import { routes } from '@/routes';

function renderAt(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={createMemoryCustomerApi()}>
        <RouterProvider router={router} />
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const list = () => screen.findByRole('list', { name: '고객 목록' });

describe('고객 2단 배치', () => {
  it('/customers: 왼쪽 목록 + 오른쪽 안내(L2). 오른쪽 칸은 폰에서 숨는다', async () => {
    renderAt('/customers');
    await list();
    const pane = screen.getByTestId('customer-pane');
    expect(within(pane).getByText('왼쪽에서 고객을 골라 주세요')).toBeInTheDocument();
    expect(pane).toHaveClass('hidden', 'md:block');
    expect(screen.getByTestId('customer-list-column')).not.toHaveClass('hidden');
  });

  it('목록에서 고객을 누르면 주소만 바뀌고 오른쪽에 상세, 목록·검색어는 그대로, 고른 줄 표시', async () => {
    const router = renderAt('/customers');
    await list();
    await userEvent.type(screen.getByRole('searchbox', { name: '고객 검색' }), '이서');
    const rows = within(await list()).getAllByRole('link');
    await userEvent.click(rows.find((a) => a.textContent?.includes('이서윤'))!);
    expect(router.state.location.pathname).toBe('/customers/c3');
    expect(await screen.findByRole('heading', { level: 1, name: '이서윤' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: '고객 검색' })).toHaveValue('이서');
    const selected = within(await list()).getByRole('link', { current: 'page' });
    expect(selected).toHaveTextContent('이서윤');
    expect(screen.queryByText('왼쪽에서 고객을 골라 주세요')).not.toBeInTheDocument();
  });

  it('/customers/:id: 폰에서는 목록을 숨기고 상세만(지금처럼), 웹에서는 상세의 "‹ 고객 목록" 링크가 숨는다', async () => {
    renderAt('/customers/c1');
    await screen.findByRole('heading', { level: 1, name: '김하늘' });
    expect(screen.getByTestId('customer-list-column')).toHaveClass('max-md:hidden');
    expect(screen.getByRole('link', { name: '‹ 고객 목록' })).toHaveClass('md:hidden');
  });

  it('목록 줄은 시안대로(L4): 머리글자 동그라미 없이 이름 · 번호 한 줄, 번호 없으면 "연락처 미등록"', async () => {
    renderAt('/customers');
    const rows = within(await list()).getAllByRole('link');
    const noPhone = rows.find((a) => a.textContent?.includes('박지민'))!;
    expect(noPhone).toHaveTextContent('박지민연락처 미등록');
    expect(rows[0]!.querySelector('[aria-hidden]')).toBeNull();
  });

  it('제목은 18px(D-5): 목록 "고객", 고객 이름', async () => {
    renderAt('/customers/c1');
    expect(await screen.findByRole('heading', { level: 1, name: '김하늘' })).toHaveClass('text-lg');
    expect(screen.getByRole('heading', { level: 1, name: '고객' })).toHaveClass('text-lg');
  });

  it('등록 창(L3 지금처럼)은 /customers/new 에서 목록 위 창으로 열린다', async () => {
    renderAt('/customers/new');
    expect(await screen.findByRole('dialog', { name: '고객 등록' })).toBeInTheDocument();
    // 창이 열리면 뒤 화면은 보조기기에서 숨는다(hidden: true로 찾는다). 목록은 창보다 늦게(비동기로) 불러오므로
    // 바로 확인하지 않고 나타날 때까지 기다린다 — 바로 확인하면 느린 CI에서 가끔 null이 나왔다.
    expect(await screen.findByRole('list', { name: '고객 목록', hidden: true })).toBeInTheDocument();
  });
});
