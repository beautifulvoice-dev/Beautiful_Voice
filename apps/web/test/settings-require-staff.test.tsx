// 담당자 필수 선택 스위치(BEA-170 일부, 설계 2026-11-29 RS1~RS3, rev.3.1 정책 §3.2). 서버 API는 #91(appointment-rules). 합성 데이터만.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemorySettingsApi, SettingsApiProvider, type SettingsApi } from '@/features/settings/api';
import { seedSettings } from '@/features/settings/mockData';
import { routes } from '@/routes';

function renderAt(api: SettingsApi) {
  const router = createMemoryRouter(routes, { initialEntries: ['/settings/staff'] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={api}>
        <RouterProvider router={router} />
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
}

const AT = '2026-11-01T00:00:00.000Z';
const twoStaff = (rules?: { requireStaffSelection: boolean }) =>
  createMemorySettingsApi({
    ...seedSettings(),
    staff: [...seedSettings().staff, { id: 'staff-2', name: '이실장', active: true, version: 1, createdAt: AT, updatedAt: AT }],
    appointmentRules: rules,
  });
const toggle = () => screen.findByRole('switch', { name: '담당자 필수 선택' });

describe('담당자 필수 선택', () => {
  it('활성 담당자가 2명 이상이면 담당자 화면 맨 위에 보이고, 기본은 꺼짐(RS1)', async () => {
    renderAt(twoStaff());
    expect(await toggle()).not.toBeChecked();
    expect(screen.getByText(/새 예약이나 시간·담당자를 바꿀 때 담당자를 꼭 골라야 해요/)).toBeInTheDocument();
  });

  it('누르면 바로 저장하고 "켜졌어요", 다시 누르면 "꺼졌어요"(RS3)', async () => {
    const api = twoStaff();
    renderAt(api);
    await userEvent.click(await toggle());
    expect(await screen.findByRole('status')).toHaveTextContent('담당자 필수 선택이 켜졌어요');
    expect((await api.getAppointmentRules()).requireStaffSelection).toBe(true);
    await userEvent.click(await toggle());
    expect(await screen.findByRole('status')).toHaveTextContent('담당자 필수 선택이 꺼졌어요');
    expect((await api.getAppointmentRules()).requireStaffSelection).toBe(false);
  });

  it('저장에 실패하면 스위치를 되돌리고 알린다', async () => {
    const base = twoStaff();
    const api: SettingsApi = { ...base, saveAppointmentRules: async () => { throw new Error('boom'); } };
    renderAt(api);
    await userEvent.click(await toggle());
    expect(await screen.findByRole('alert')).toHaveTextContent('바꾸지 못했어요');
    await waitFor(async () => expect(await toggle()).not.toBeChecked());
  });

  it('이미 켜진 매장은 켜진 채로 보인다', async () => {
    renderAt(twoStaff({ requireStaffSelection: true }));
    expect(await toggle()).toBeChecked();
  });

  it('활성 담당자가 1명 이하면 숨긴다(RS2, 명세 §3.2)', async () => {
    renderAt(createMemorySettingsApi());
    await screen.findByRole('list', { name: '담당자 목록' });
    expect(screen.queryByRole('switch', { name: '담당자 필수 선택' })).not.toBeInTheDocument();
  });

  it('규칙을 읽지 못하면 "꺼짐"으로 보이지 않고, 불러오지 못했다는 안내와 다시 불러오기(#112 리뷰)', async () => {
    const base = twoStaff({ requireStaffSelection: true });
    let fail = true;
    const api: SettingsApi = { ...base, getAppointmentRules: async () => { if (fail) throw new Error('boom'); return base.getAppointmentRules(); } };
    renderAt(api);
    expect(await screen.findByText('담당자 필수 선택을 불러오지 못했어요.')).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '담당자 필수 선택' })).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '다시 불러오기' }));
    expect(await toggle()).toBeChecked();
  });
});

