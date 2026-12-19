// BEA-166 수용 기준(영업시간): 저장하고 다시 열면 그대로 · 잘못된 시각은 이유와 함께 거부 · 실패 ≠ 비어 있음. 데이터는 합성(절대 규칙 8).
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemorySettingsApi, SettingsApiProvider, SettingsNotFoundError, type SettingsApi } from '@/features/settings/api';
import { fromDraft, hoursSummary, timeOptions, toDraft, weekdayAt, weeklyChanges } from '@/features/settings/hours';
import { seedSettings } from '@/features/settings/mockData';
import { HOURS_RULE_TEXT, HOURS_SAVED_TEXT, HOURS_UNSET_TEXT } from '@/pages/settings/HoursPage';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

function renderAt(path: string, api: SettingsApi = createMemorySettingsApi()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SettingsApiProvider value={api}>
        <RouterProvider router={router} />
      </SettingsApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const unsetApi = () => createMemorySettingsApi({ ...seedSettings(), businessHours: null });
/** 요일마다 "정기 휴무" 스위치(켜짐 = 쉬는 날). */
const holiday = (day: string) => screen.getByRole('switch', { name: `${day}요일 정기 휴무` });
const findHoliday = (day: string) => screen.findByRole('switch', { name: `${day}요일 정기 휴무` });
const weeklyDays = async (api: SettingsApi) => (await api.listClosures()).flatMap((c) => (c.kind === 'weekly' ? [c.weekday] : []));
/** 시각 칸(SEED 펼치는 목록, 멘토링 12/01 캘린더와 같은 부품) — 이름은 "월요일 여는 시각 10:00". */
const select = (label: string) => screen.getByLabelText(new RegExp(`^${label}( |$)`));
const findSelect = (label: string) => screen.findByLabelText(new RegExp(`^${label}( |$)`));
async function pick(label: string, hhmm: string) {
  const trigger = await findSelect(label);
  await userEvent.click(trigger);
  // 요일마다 목록이 있어 같은 시각이 여러 개 — 이 칸이 연 목록(aria-controls)에서 고른다.
  const own = screen.getAllByRole('option', { name: hhmm }).find((o) => o.closest('[role="listbox"]')?.id === trigger.getAttribute('aria-controls'));
  await userEvent.click(own!);
  await waitFor(() => expect(select(label)).toHaveTextContent(hhmm));
}

describe('영업시간 값 바꾸기', () => {
  it('아직 안 넣었으면 모든 요일을 10:00~20:00 예시로 켜 둔다', () => {
    const d = toDraft(null);
    expect(Object.values(d).every((x) => x.isOpen && x.open === '10:00' && x.close === '20:00')).toBe(true);
  });

  it('쉬는 날은 키를 빼고, 화면이 고치지 않는 2번째 구간은 그대로 보낸다', () => {
    const d = toDraft({ '2': [{ open: '10:00', close: '13:00' }, { open: '14:00', close: '20:00' }] });
    expect(d[1].isOpen).toBe(false);
    expect(fromDraft(d)).toEqual({ '2': [{ open: '10:00', close: '13:00' }, { open: '14:00', close: '20:00' }] });
  });

  it('매주 휴무인 요일은 영업시간이 남아 있어도 정기 휴무로 보인다', () => {
    const w = [{ open: '10:00', close: '20:00' }];
    const d = toDraft({ '1': w, '2': w }, [1]);
    expect([d[1].isOpen, d[2].isOpen]).toEqual([false, true]);
    expect(fromDraft(d)).toEqual({ '2': w }); // 정기 휴무 요일은 영업시간에서도 뺀다
  });

  it('스위치를 바꾼 요일만 더하기·지우기를 구한다(같은 요일 여러 줄이면 모두 지움, #63 옵마 리뷰)', () => {
    const weekly = (id: string, weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7) => ({ id, kind: 'weekly' as const, weekday, note: null });
    const base = toDraft(null, [1]); // 열었을 때: 월 정기 휴무
    const d = toDraft(null, [3]); // 지금: 월 영업으로 바꾸고 수 정기 휴무로 바꿈
    const latest = [weekly('a', 1), weekly('b', 1), weekly('t', 2), { id: 'v', kind: 'vacation' as const, startDate: '2026-12-24', endDate: '2026-12-26', note: null }];
    const { add, remove } = weeklyChanges(d, base, latest);
    expect(add).toEqual([3]);
    expect(remove.map((c) => c.id)).toEqual(['a', 'b']); // 화요일(t)은 이 화면에서 안 바꿨으니 그대로
  });

  it('목록 한 줄 요약(W13 디자인: 가장 흔한 시간 · 정기 휴무 요일)', () => {
    expect(hoursSummary(null)).toBe('아직 안 넣음');
    expect(hoursSummary({})).toBe('모두 쉬는 날');
    expect(hoursSummary(seedSettings().businessHours, [1])).toBe('10:00–20:00 외 · 월요일 정기 휴무');
    const w = [{ open: '10:00', close: '20:00' }];
    const all = { '1': w, '2': w, '3': w, '4': w, '5': w, '6': w, '7': w };
    expect(hoursSummary(all)).toBe('10:00–20:00');
    // 영업시간에 남아 있어도 매주 휴무 요일은 쉬는 날로 센다(#63 리뷰).
    expect(hoursSummary(all, [3])).toBe('10:00–20:00 · 수요일 정기 휴무');
  });
  it('30분 단위가 아닌 저장 값도 목록에 남긴다 · 오류 위치에서 요일을 꺼낸다', () => {
    expect(timeOptions(['10:00', '10:30'], '10:15')).toEqual(['10:00', '10:15', '10:30']);
    expect(weekdayAt('2[0]')).toBe(2);
    expect(weekdayAt('7')).toBe(7);
    expect(weekdayAt(undefined)).toBeNull();
  });
});

describe('설정 목록', () => {
  it('폰: 매장 이름·설정 목록(카본 순서), 매장 정보에 영업시간 요약, M1 밖 항목은 곧 열려요', async () => {
    setTestWidth(375);
    const router = renderAt('/settings');
    const list = await screen.findByRole('list', { name: '설정 항목' });
    const info = await within(list).findByRole('link', { name: /매장 정보.*영업시간 10:00–20:00/ });
    expect(within(list).getAllByRole('link').map((a) => a.textContent?.split(/\d|영업|다음|없음|원장|기존|›/)[0])).toEqual(["매장 정보", "휴무·휴가", "메뉴", "담당자", "문자 양식", "고객 장부 가져오기 (CSV)", "종이 장부 가져오기 (사진)", "폰 앱 연결", "로그아웃"]);
    for (const name of ['AI 반영 방식', '마이크', '내 정보']) {
      expect(within(list).getByText(name).closest('[aria-disabled="true"]')).toHaveTextContent('곧 열려요');
    }
    await userEvent.click(info);
    expect(router.state.location.pathname).toBe('/settings/shop-info');
  });

  it('웹: 왼쪽 설정 내비 + 오른쪽 매장 정보, 영업시간 줄을 누르면 영업시간 화면', async () => {
    const router = renderAt('/settings');
    const nav = await screen.findByRole('navigation', { name: '설정 항목' });
    expect(within(nav).getByRole('link', { name: '매장 정보' })).toHaveAttribute('aria-current');
    expect(await screen.findByRole('heading', { name: '매장 정보' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('link', { name: /10:00–20:00/ }));
    expect(router.state.location.pathname).toBe('/settings/hours');
    await userEvent.click(within(nav).getByRole('link', { name: '메뉴' }));
    expect(router.state.location.pathname).toBe('/settings/menus');
  });
});

describe('영업시간 화면', () => {
  it('월요일 정기 휴무를 끄고 시각을 골라 저장하면, 매주 휴무가 지워지고 다시 열어도 그대로다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/hours', api);
    expect(await findHoliday('월')).toBeChecked(); // 합성 데이터: 매주 월요일 휴무
    await userEvent.click(holiday('월'));
    await pick('월요일 여는 시각', '09:30');
    await pick('월요일 닫는 시각', '24:00');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));

    expect(await screen.findByRole('status')).toHaveTextContent(HOURS_SAVED_TEXT);
    expect((await api.getBusinessHours())?.['1']).toEqual([{ open: '09:30', close: '24:00' }]);
    expect(await weeklyDays(api)).toEqual([]);

    cleanup();
    renderAt('/settings/hours', api);
    expect(await findHoliday('월')).not.toBeChecked();
    expect(await findSelect('월요일 여는 시각')).toHaveTextContent('09:30');
  });

  it('저장하면 화면을 저장된 모양(구간 정렬)으로 맞춘다 — 다시 열었을 때와 같다', async () => {
    const api = createMemorySettingsApi({
      ...seedSettings(),
      businessHours: { '2': [{ open: '10:00', close: '13:00' }, { open: '14:00', close: '20:00' }] },
    });
    renderAt('/settings/hours', api);
    // 첫 구간을 둘째 구간보다 늦게 옮긴다 → 저장 값은 [14:00~20:00, 20:30~21:00]
    await pick('화요일 닫는 시각', '21:00');
    await pick('화요일 여는 시각', '20:30');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect(select('화요일 여는 시각')).toHaveTextContent('14:00');
    expect(select('화요일 닫는 시각')).toHaveTextContent('20:00');
  });

  it('정기 휴무를 켜면 쉬는 날이 되고, 매주 휴무로 저장된다(W13 디자인)', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/hours', api);
    await userEvent.click(await findHoliday('일'));
    expect(screen.queryByLabelText(/^일요일 여는 시각/)).toBeNull();
    expect(screen.getAllByText('쉬는 날')).toHaveLength(2); // 월·일
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect((await api.getBusinessHours())?.['7']).toBeUndefined();
    expect(await weeklyDays(api)).toEqual([1, 7]);
    expect((await api.listClosures()).filter((c) => c.kind === 'vacation')).toHaveLength(1); // 날짜 휴무는 그대로
  });

  it('매주 휴무 저장이 중간에 끊겨도 다시 누르면 두 줄이 되지 않는다', async () => {
    const api = createMemorySettingsApi();
    const keys: (string | undefined)[] = [];
    let fail = true;
    const flaky: SettingsApi = {
      ...api,
      addClosure: async (input, o) => {
        keys.push(o?.idempotencyKey);
        const created = await api.addClosure(input, o); // 서버에는 저장된다
        if (fail) throw new Error('response lost');
        return created;
      },
    };
    renderAt('/settings/hours', flaky);
    await userEvent.click(await findHoliday('토'));
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('저장하지 못했어요');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect(await weeklyDays(api)).toEqual([1, 6]);
    expect(keys[0]).toMatch(/:weekly-add:6$/u);
  });

  it('닫는 시각이 여는 시각보다 빠르면 그 요일 줄에 이유를 보이고 저장하지 않는다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/hours', api);
    await pick('화요일 여는 시각', '21:00');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('화요일: 여는 시각이 닫는 시각보다 빨라야 해요.');
    expect((await api.getBusinessHours())?.['2']).toEqual([{ open: '10:00', close: '20:00' }]);
    // 고치기 시작하면 문구를 닫는다.
    await pick('화요일 여는 시각', '10:00');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('아직 안 넣은 매장은 안내와 예시 값을 보이고, 저장하면 안내가 사라진다', async () => {
    const api = unsetApi();
    renderAt('/settings/hours', api);
    expect(await screen.findByText(HOURS_UNSET_TEXT)).toBeInTheDocument();
    expect(holiday('화')).not.toBeChecked(); // 예시 값으로 영업
    expect(holiday('월')).toBeChecked(); // 이미 있는 매주 휴무는 그대로 정기 휴무
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect(screen.queryByText(HOURS_UNSET_TEXT)).toBeNull();
    expect(Object.keys((await api.getBusinessHours()) ?? {})).toHaveLength(6);
  });

  it('불러오기 실패는 빈 화면이 아니라 다시 시도로 보인다', async () => {
    const api = createMemorySettingsApi();
    let fail = true;
    const flaky: SettingsApi = { ...api, getBusinessHours: () => (fail ? Promise.reject(new Error('offline')) : api.getBusinessHours()) };
    renderAt('/settings/hours', flaky);
    const retry = await screen.findByRole('button', { name: '다시 시도' });
    fail = false;
    await userEvent.click(retry);
    expect(await findHoliday('화')).not.toBeChecked();
  });

  it('저장이 끊기면 다시 누를 수 있고, 같은 키로 다시 보낸다', async () => {
    const api = createMemorySettingsApi();
    const keys: (string | undefined)[] = [];
    let fail = true;
    const flaky: SettingsApi = {
      ...api,
      putBusinessHours: (h, o) => {
        keys.push(o?.idempotencyKey);
        return fail ? Promise.reject(new Error('offline')) : api.putBusinessHours(h, o);
      },
    };
    renderAt('/settings/hours', flaky);
    await userEvent.click(await screen.findByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('저장하지 못했어요');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/:hours$/u);
  });

  it('지우려던 매주 휴무가 이미 지워졌으면(404) 저장은 성공으로 본다(#63 리뷰)', async () => {
    const api = createMemorySettingsApi();
    const flaky: SettingsApi = {
      ...api,
      removeClosure: async (id, o) => {
        await api.removeClosure(id, o); // 다른 기기가 먼저 지운 셈
        throw new SettingsNotFoundError();
      },
    };
    renderAt('/settings/hours', flaky);
    await userEvent.click(await findHoliday('월'));
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('status')).toHaveTextContent(HOURS_SAVED_TEXT);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(await weeklyDays(api)).toEqual([]);
  });

  it('화면을 연 뒤 다른 기기에서 넣은 정기 휴무를, 다른 요일만 고쳐 저장해도 지우지 않는다(#63 옵마 리뷰)', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/hours', api);
    expect(await findHoliday('화')).not.toBeChecked();
    await api.addClosure({ kind: 'weekly', weekday: 2, note: null }); // 다른 기기에서 화요일 정기 휴무
    await pick('수요일 닫는 시각', '19:00'); // 이 화면에서는 수요일 시각만 바꿈
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('status');
    expect(await weeklyDays(api)).toEqual([1, 2]);
  });

  it('영업시간 규칙 안내를 보인다', async () => {
    renderAt('/settings/hours');
    expect(await screen.findByText(HOURS_RULE_TEXT)).toBeInTheDocument();
  });
});
