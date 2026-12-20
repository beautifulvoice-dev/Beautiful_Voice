import { Navigate, type RouteObject } from 'react-router';
import { AppShell } from '@/components/layout/AppShell';
import { EmptyState } from '@/components/states/DataState';
import { RequireSession } from '@/features/auth/RequireSession';
import { AutoAppliedPage } from '@/pages/home/AutoApplied';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { RecentBookingsPage } from '@/pages/home/RecentBookings';
import { UnreadContactsPage } from '@/pages/home/UnreadContacts';
import { CalendarPage } from '@/pages/calendar/CalendarPage';
import { LoginPage } from '@/pages/LoginPage';
import { CustomerDetailPage } from '@/pages/customers/CustomerDetailPage';
import { CustomerFormPage } from '@/pages/customers/CustomerFormPage';
import { CustomersPage } from '@/pages/customers/CustomersPage';
import { ClosuresPage } from '@/pages/settings/ClosuresPage';
import { CustomerImportPage } from '@/pages/settings/CustomerImportPage';
import { HoursPage } from '@/pages/settings/HoursPage';
import { LedgerImportPage } from '@/pages/settings/LedgerImportPage';
import { AppPairingPage } from '@/pages/settings/AppPairingPage';
import { LogoutPage } from '@/pages/settings/LogoutPage';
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
      // 첫 화면은 홈(내가 허가할 일) — rev.3.1 웹 와이어프레임 머리줄이 `홈 [N] · 캘린더 · 고객 · 문자·설정` 순서이고
      // 앱도 허가 탭이 초기 진입 화면이다(QA#16, 12/02).
      { index: true, element: <Navigate to="/home" replace /> },
      { path: 'home', element: <CompletionHomePreview /> },
      { path: 'home/contacts', element: <UnreadContactsPage /> },
      { path: 'home/recent', element: <RecentBookingsPage /> },
      { path: 'home/auto-applied', element: <AutoAppliedPage /> },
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
          { path: 'customer-import', element: <CustomerImportPage /> },
          { path: 'ledger-import', element: <LedgerImportPage /> },
          { path: 'app-pairing', element: <AppPairingPage /> },
          { path: 'logout', element: <LogoutPage /> },
        ],
      },
      { path: '*', element: <EmptyState title="없는 화면이에요" /> },
    ],
  },
];
