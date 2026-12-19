// 예약장 옮기는 중 스위치(정본 D-173). 서버는 settings/appointment-rules의 ledgerMove·ledgerMoveUntil. 합성 데이터만.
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
  const router = createMemoryRouter(routes, { initialEntries: ['/settings/customer-import'] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={api}>
        <RouterProvider router={router} />
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
}
const toggle = () => screen.findByRole('switch', { name: '예약장 옮기는 중' });

describe('예약장 옮기는 중(D-173)', () => {
  it('처음은 꺼짐, 켜면 꺼지는 때를 알리고 담당자 필수는 건드리지 않는다, 끄면 안내가 사라진다', async () => {
    const api = createMemorySettingsApi({ ...seedSettings(), appointmentRules: { requireStaffSelection: true } });
    renderAt(api);
    expect(await toggle()).not.toBeChecked();
    await userEvent.click(await toggle());
    await waitFor(async () => expect(await toggle()).toBeChecked());
    expect(screen.getByText(/에 꺼져요\.$/)).toBeInTheDocument();
    expect((await api.getAppointmentRules()).requireStaffSelection).toBe(true);
    await userEvent.click(await toggle());
    await waitFor(async () => expect(await toggle()).not.toBeChecked());
    expect(screen.queryByText(/에 꺼져요\.$/)).not.toBeInTheDocument();
  });

  it('저장에 실패하면 그대로 두고 알린다', async () => {
    const base = createMemorySettingsApi();
    renderAt({ ...base, saveAppointmentRules: async () => { throw new Error('boom'); } });
    await userEvent.click(await toggle());
    expect(await screen.findByRole('alert')).toHaveTextContent('바꾸지 못했어요');
    expect(await toggle()).not.toBeChecked();
  });
});
