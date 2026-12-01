import { Navigate, type RouteObject } from 'react-router';
import { AppShell } from '@/components/layout/AppShell';
import { EmptyState } from '@/components/states/DataState';
import { RequireSession } from '@/features/auth/RequireSession';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { CalendarPage } from '@/pages/calendar/CalendarPage';
import { LoginPage } from '@/pages/LoginPage';
import { CustomerDetailPage } from '@/pages/customers/CustomerDetailPage';
import { CustomerFormPage } from '@/pages/customers/CustomerFormPage';
import { CustomersPage } from '@/pages/customers/CustomersPage';
import { ClosuresPage } from '@/pages/settings/ClosuresPage';
import { HoursPage } from '@/pages/settings/HoursPage';
import { MenusPage } from '@/pages/settings/MenusPage';
import { StaffPage } from '@/pages/settings/StaffPage';
import { SettingsLayout, SettingsPage } from '@/pages/settings/SettingsPage';
import { ShopInfoPage } from '@/pages/settings/ShopInfoPage';
import { TemplatesPage } from '@/pages/settings/TemplatesPage';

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
      // ASSUMPTION: 첫 화면은 메뉴 첫 칸인 캘린더 — 와이어프레임(11/21)으로 확인.
      { index: true, element: <Navigate to="/calendar" replace /> },
      // ASSUMPTION: 홈(완료 카드)은 실제 모드에도 열되 첫 화면은 캘린더로 둔다 — 첫 화면을 홈으로 바꿀지는 명세 확인 후.
      { path: 'home', element: <CompletionHomePreview /> },
      { path: 'calendar', element: <CalendarPage /> },
      {
        // 2단 배치(설계 2026-11-29 L1~L3): /customers·/customers/:id가 같은 틀(왼쪽 목록 | 오른쪽 칸)을 쓴다 —
        // 고객을 바꿔도 목록·검색어가 새로 만들어지지 않는다. 등록은 목록 위 시트(W5) — /customers/new 로 바로 들어와도 열린다.
        path: 'customers',
        element: <CustomersPage />,
        children: [
          { index: true, element: null },
          { path: 'new', element: null },
          { path: ':id', element: <CustomerDetailPage /> },
        ],
      },
      { path: 'customers/:id/edit', element: <CustomerFormPage /> },
      {
        path: 'settings',
        element: <SettingsLayout />,
        children: [
          { index: true, element: <SettingsPage /> },
          { path: 'shop-info', element: <ShopInfoPage /> },
          { path: 'hours', element: <HoursPage /> },
          { path: 'closures', element: <ClosuresPage /> },
          { path: 'menus', element: <MenusPage /> },
          { path: 'staff', element: <StaffPage /> },
          { path: 'templates', element: <TemplatesPage /> },
        ],
      },
      { path: '*', element: <EmptyState title="없는 화면이에요" /> },
    ],
  },
];
