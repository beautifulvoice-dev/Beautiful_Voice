import { Navigate, type RouteObject } from 'react-router';
import { AppShell } from '@/components/layout/AppShell';
import { lazy, Suspense, type ComponentType } from 'react';
import { EmptyState, LoadingState } from '@/components/states/DataState';
import { RequireSession } from '@/features/auth/RequireSession';
import { AutoAppliedPage } from '@/pages/home/AutoApplied';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { RecentBookingsPage } from '@/pages/home/RecentBookings';
import { UnreadContactsPage } from '@/pages/home/UnreadContacts';
import { LoginPage } from '@/pages/LoginPage';

/**
 * 화면 코드를 그 화면을 열 때 받는다 — 첫 화면(로그인·홈)만 처음 묶음에 둔다(체감 로딩, 12/21).
 * 화면마다 Suspense를 둬서 받는 동안 그 자리만 뼈대가 된다(앱 머리줄·설정 목록은 그대로).
 */
function page<M>(load: () => Promise<M>, name: keyof M) {
  const Page = lazy(async () => ({ default: (await load())[name] as ComponentType }));
  return (
    <Suspense fallback={<LoadingState />}>
      <Page />
    </Suspense>
  );
}
const settings = () => import('@/pages/settings/SettingsPage');

export const routes: RouteObject[] = [
  { path: 'login', element: <LoginPage /> },
  {
    // 로그인한 원장만 매장 화면을 본다 (U-1·U-2, F-04).
    element: (
      <RequireSession>
        <AppShell />
      </RequireSession>
    ),
    children: [
      // 첫 화면은 홈(내가 허가할 일) — rev.3.1 웹 와이어프레임 머리줄이 `홈 [N] · 캘린더 · 고객 · 문자·설정` 순서이고
      // 앱도 허가 탭이 초기 진입 화면이다(QA#16, 12/02).
      { index: true, element: <Navigate to="/home" replace /> },
      { path: 'home', element: <CompletionHomePreview /> },
      { path: 'home/contacts', element: <UnreadContactsPage /> },
      { path: 'home/recent', element: <RecentBookingsPage /> },
      { path: 'home/auto-applied', element: <AutoAppliedPage /> },
      { path: 'calendar', element: page(() => import('@/pages/calendar/CalendarPage'), 'CalendarPage') },
      {
        // 2단 배치(설계 2026-11-29 L1~L3): /customers·/customers/:id가 같은 틀(왼쪽 목록 | 오른쪽 칸)을 쓴다 —
        // 고객을 바꿔도 목록·검색어가 새로 만들어지지 않는다. 등록은 목록 위 시트(W5) — /customers/new 로 바로 들어와도 열린다.
        path: 'customers',
        element: page(() => import('@/pages/customers/CustomersPage'), 'CustomersPage'),
        children: [
          { index: true, element: null },
          { path: 'new', element: null },
          { path: ':id', element: page(() => import('@/pages/customers/CustomerDetailPage'), 'CustomerDetailPage') },
        ],
      },
      { path: 'customers/:id/edit', element: page(() => import('@/pages/customers/CustomerFormPage'), 'CustomerFormPage') },
      {
        path: 'settings',
        element: page(settings, 'SettingsLayout'),
        children: [
          { index: true, element: page(settings, 'SettingsPage') },
          { path: 'shop-info', element: page(() => import('@/pages/settings/ShopInfoPage'), 'ShopInfoPage') },
          { path: 'hours', element: page(() => import('@/pages/settings/HoursPage'), 'HoursPage') },
          { path: 'closures', element: page(() => import('@/pages/settings/ClosuresPage'), 'ClosuresPage') },
          { path: 'menus', element: page(() => import('@/pages/settings/MenusPage'), 'MenusPage') },
          { path: 'staff', element: page(() => import('@/pages/settings/StaffPage'), 'StaffPage') },
          { path: 'templates', element: page(() => import('@/pages/settings/TemplatesPage'), 'TemplatesPage') },
          { path: 'customer-import', element: page(() => import('@/pages/settings/CustomerImportPage'), 'CustomerImportPage') },
          { path: 'ledger-import', element: page(() => import('@/pages/settings/LedgerImportPage'), 'LedgerImportPage') },
          { path: 'app-pairing', element: page(() => import('@/pages/settings/AppPairingPage'), 'AppPairingPage') },
          { path: 'logout', element: page(() => import('@/pages/settings/LogoutPage'), 'LogoutPage') },
        ],
      },
      { path: '*', element: <EmptyState title="없는 화면이에요" /> },
    ],
  },
];
