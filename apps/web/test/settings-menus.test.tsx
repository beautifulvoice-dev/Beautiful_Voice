// BEA-167 수용 기준(메뉴): 등록·수정·숨김이 되고 기본 시간·기본 가격(rev.3.1 §4.2, 0원 이상)이 저장된다 · 잘못된 값은 이유와 함께 거부 · 동시 수정은 안내. 데이터는 합성(절대 규칙 8).
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemorySettingsApi, SettingsApiProvider, type SettingsApi } from '@/features/settings/api';
import { createHttpSettingsApi } from '@/features/settings/httpApi';
import { formatPrice, menuSummaryText, menuTimeText, parsePriceText } from '@/features/settings/menus';
import { PRICE_ERROR_TEXT } from '@/features/settings/messages';
import { createHttp, type Fetcher } from '@/lib/http';
import { MENU_CONFLICT_TEXT } from '@/pages/settings/MenusPage';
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

const menuList = () => screen.findByRole('list', { name: '메뉴 목록' });
const rows = async () => within(await menuList()).getAllByRole('listitem').map((li) => li.textContent);
const sheet = () => screen.findByRole('dialog');
/** 시간 고르기(SEED QuantityPicker): "정하기" → 처음 값, 버튼 한 번 = 5분. */
const btn = (dialog: HTMLElement, name: string) => within(dialog).getByRole('button', { name });
const minutes = (dialog: HTMLElement, label: string) => within(within(dialog).getByRole('group', { name: label })).getByLabelText(`${label} 분`);
async function press(dialog: HTMLElement, name: string, times = 1) {
  for (let i = 0; i < times; i++) await userEvent.click(btn(dialog, name));
}

async function save(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: '저장' }));
}
/** 기본 가격 칸. 라벨에 설명이 함께 있어 앞부분으로 찾는다. */
const priceBox = (dialog: HTMLElement) => within(dialog).getByRole('textbox', { name: /^기본 가격/ });
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

describe('메뉴 문구·값', () => {
  it('목록 한 줄 시간 설명', () => {
    expect(menuTimeText({ defaultDurationMin: 60, defaultPrepMin: 10 })).toBe('관리 60분 · 준비 10분');
    expect(menuTimeText({ defaultDurationMin: 50, defaultPrepMin: null })).toBe('관리 50분');
    expect(menuTimeText({ defaultDurationMin: null, defaultPrepMin: 0 })).toBe('준비 0분');
    expect(menuTimeText({ defaultDurationMin: null, defaultPrepMin: null })).toBe('시간 안 정함');
  });

  it('목록 한 줄에 가격을 붙인다 — 0원은 쓰지 않는다', () => {
    expect(menuSummaryText({ defaultDurationMin: 60, defaultPrepMin: null, defaultPrice: 80000 })).toBe('관리 60분 · 80,000원');
    expect(menuSummaryText({ defaultDurationMin: 60, defaultPrepMin: null, defaultPrice: 0 })).toBe('관리 60분');
    expect(formatPrice(1234567)).toBe('1,234,567');
  });

  it('가격 칸 글: 쉼표·"원"은 무시, 비우면 0, 음수·소수·글자는 거부', () => {
    expect(parsePriceText('80,000')).toBe(80000);
    expect(parsePriceText(' 80000원 ')).toBe(80000);
    expect(parsePriceText('')).toBe(0);
    expect(parsePriceText('0')).toBe(0);
    expect(parsePriceText('-5000')).toBeNull();
    expect(parsePriceText('1.5')).toBeNull();
    expect(parsePriceText('만원')).toBeNull();
    expect(parsePriceText('99999999999')).toBeNull(); // DB 정수 상한 밖
  });

});

describe('메뉴 화면', () => {
  it('폰 설정 목록에서 개수를 보고 들어간다', async () => {
    setTestWidth(375); // 요약이 붙은 목록은 폰 배치(웹은 왼쪽 내비)
    const router = renderAt('/settings');
    await userEvent.click(await screen.findByRole('link', { name: /메뉴.*2개/ }));
    expect(router.state.location.pathname).toBe('/settings/menus');
  });

  it('사용 중인 메뉴와 시간·가격을 보이고, 숨긴 메뉴는 접어 둔다', async () => {
    renderAt('/settings/menus');
    expect(await rows()).toEqual(['수분 관리관리 60분 · 준비 10분 · 80,000원›', '등 관리관리 90분 · 준비 10분›']);
    expect(screen.getByText('숨긴 메뉴 1개')).toBeInTheDocument();
  });

  it('시간을 정하고 ＋/－로 맞춰 메뉴를 추가한다(디자인 부품 QuantityPicker)', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await press(d, '관리 시간 정하기'); // 60분
    await press(d, '준비 시간 정하기'); // 10분
    await press(d, '준비 시간 5분 늘리기', 2); // 20분
    expect(minutes(d, '준비 시간')).toHaveValue('20');
    await save(d);
    await closed();
    expect(await rows()).toContain('얼굴 관리관리 60분 · 준비 20분›');
    expect((await api.listMenus()).at(-1)).toMatchObject({ name: '얼굴 관리', defaultDurationMin: 60, defaultPrepMin: 20 });
  });

  it.each([
    ['63', '7'],
    ['600', '180'], // rev.3.1 상한(시술 600·정리 180) — 세 자리도 잘리지 않는다
  ])('관리 %s분·준비 %s분을 잘리지 않고 직접 입력해 저장한다(#78 리뷰)', async (duration, prep) => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    const d = await sheet();
    await userEvent.clear(minutes(d, '준비 시간'));
    await userEvent.type(minutes(d, '준비 시간'), prep);
    await userEvent.clear(minutes(d, '관리 시간'));
    await userEvent.type(minutes(d, '관리 시간'), duration);
    await save(d);
    await closed();
    expect((await api.listMenus()).find((m) => m.name === '수분 관리')).toMatchObject({
      defaultDurationMin: Number(duration),
      defaultPrepMin: Number(prep),
    });
  });

  it('시간을 비워도 저장된다', async () => {
    renderAt('/settings/menus');
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '상담');
    await save(d);
    await closed();
    expect(await rows()).toContain('상담시간 안 정함›');
  });

  it('누르면 고칠 수 있고, 고친 시간이 저장된다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    const d = await sheet();
    expect(minutes(d, '관리 시간')).toHaveValue('60');
    await press(d, '관리 시간 5분 늘리기', 3); // 75분
    await save(d);
    await closed();
    expect((await api.listMenus()).find((m) => m.name === '수분 관리')).toMatchObject({ defaultDurationMin: 75, version: 2 });
  });

  it('이름이 비면 이유를 보이고 저장하지 않는다. 관리 시간은 5분 밑으로 내려가지 않는다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await press(d, '관리 시간 정하기');
    await press(d, '관리 시간 5분 줄이기', 11); // 60 → 5에서 멈춤
    expect(minutes(d, '관리 시간')).toHaveValue('5');
    expect(btn(d, '관리 시간 5분 줄이기')).toBeDisabled();
    await save(d);
    expect(await within(d).findByText('이름을 입력해 주세요.')).toBeInTheDocument();
    expect(await api.listMenus({ includeInactive: true })).toHaveLength(3);
  });

  it('정한 시간을 비우면 "시간 안 정함"으로 저장된다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /등 관리/ }));
    const d = await sheet();
    await press(d, '준비 시간 비우기');
    expect(within(within(d).getByRole('group', { name: '준비 시간' })).getByText('정하지 않음')).toBeInTheDocument();
    await save(d);
    await closed();
    expect((await api.listMenus()).find((m) => m.name === '등 관리')).toMatchObject({ defaultDurationMin: 90, defaultPrepMin: null });
  });

  it('숨기면 숨긴 메뉴로 가고, 다시 보이기로 되돌린다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /등 관리/ }));
    await userEvent.click(within(await sheet()).getByRole('button', { name: '메뉴 숨기기' }));
    await closed();
    await waitFor(async () => expect(await rows()).toEqual(['수분 관리관리 60분 · 준비 10분 · 80,000원›']));
    expect(screen.getByText('숨긴 메뉴 2개')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '등 관리 다시 보이기' }));
    await waitFor(async () => expect(await rows()).toHaveLength(2));
    expect((await api.listMenus()).map((m) => m.name)).toEqual(['수분 관리', '등 관리']);
  });

  it('추가한 뒤 다시 "메뉴 추가"를 열면 칸이 비어 있다(#61 리뷰)', async () => {
    renderAt('/settings/menus');
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    let d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await press(d, '관리 시간 정하기');
    await save(d);
    await closed();
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    d = await sheet();
    expect(within(d).getByLabelText('이름')).toHaveValue('');
    expect(within(within(d).getByRole('group', { name: '관리 시간' })).getByText('정하지 않음')).toBeInTheDocument();
  });

  it('저장하지 않고 닫았다 다시 열면 저장된 값으로 돌아간다', async () => {
    renderAt('/settings/menus');
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    const name = within(await sheet()).getByLabelText('이름');
    await userEvent.clear(name);
    await userEvent.type(name, '고치던 이름');
    await userEvent.keyboard('{Escape}');
    await closed();
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    expect(within(await sheet()).getByLabelText('이름')).toHaveValue('수분 관리');
  });

  it('응답만 끊긴 추가는 닫았다 다시 열어도 입력과 키가 남아 한 번만 저장된다(#59 리뷰와 같은 경우)', async () => {
    const api = createMemorySettingsApi();
    const keys: (string | undefined)[] = [];
    let dropResponse = true;
    const flaky: SettingsApi = {
      ...api,
      addMenu: async (input, o) => {
        keys.push(o?.idempotencyKey);
        const created = await api.addMenu(input, o); // 서버에는 저장된다
        if (dropResponse) throw new Error('response lost');
        return created;
      },
    };
    renderAt('/settings/menus', flaky);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    let d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await save(d);
    expect(await within(d).findByRole('alert')).toHaveTextContent('저장하지 못했어요');
    await userEvent.keyboard('{Escape}');
    await closed();
    expect(await rows()).toContain('얼굴 관리시간 안 정함›'); // 닫을 때 목록을 다시 읽음

    dropResponse = false;
    await userEvent.click(screen.getByRole('button', { name: '메뉴 추가' }));
    d = await sheet();
    expect(within(d).getByLabelText('이름')).toHaveValue('얼굴 관리');
    await save(d);
    await closed();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect((await api.listMenus()).filter((m) => m.name === '얼굴 관리')).toHaveLength(1);
  });

  it('저장 중에는 시트를 닫을 수 없고, 응답이 오면 한 번만 저장된다(#61 옵마 리뷰)', async () => {
    const api = createMemorySettingsApi();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: SettingsApi = {
      ...api,
      addMenu: async (input, o) => {
        await gate; // 응답이 늦다
        return api.addMenu(input, o);
      },
    };
    renderAt('/settings/menus', slow);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await save(d);
    await userEvent.keyboard('{Escape}'); // 응답 전에 닫으려 해도
    expect(screen.getByRole('dialog', { name: '메뉴 추가' })).toBeInTheDocument();
    release();
    await closed();
    expect((await api.listMenus()).filter((m) => m.name === '얼굴 관리')).toHaveLength(1);
  });

  it('다른 곳에서 먼저 고쳤으면 안내하고 새 내용으로 다시 채운다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    const d = await sheet();
    // 그사이 다른 기기에서 이름을 바꿨다.
    const [first] = await api.listMenus();
    await api.updateMenu(first!.id, { version: first!.version, name: '수분 진정 관리' });

    await press(d, '관리 시간 5분 늘리기');
    await save(d);
    expect(await screen.findByText(MENU_CONFLICT_TEXT)).toBeInTheDocument();
    expect(within(await sheet()).getByLabelText('이름')).toHaveValue('수분 진정 관리');
    expect((await api.listMenus())[0]).toMatchObject({ name: '수분 진정 관리', defaultDurationMin: 60 });
  });

  it('가격을 넣어 메뉴를 추가하면 목록에 쉼표와 함께 보인다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    const price = priceBox(d);
    expect(price).toHaveAttribute('inputmode', 'numeric');
    await userEvent.type(price, '65000');
    await userEvent.tab();
    expect(price).toHaveValue('65,000');
    await save(d);
    await closed();
    expect(await rows()).toContain('얼굴 관리시간 안 정함 · 65,000원›');
    expect((await api.listMenus()).at(-1)).toMatchObject({ name: '얼굴 관리', defaultPrice: 65000 });
  });

  it('가격을 비우고 추가하면 0원으로 저장된다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await save(d);
    await closed();
    expect((await api.listMenus()).at(-1)).toMatchObject({ name: '얼굴 관리', defaultPrice: 0 });
  });

  it('가격을 고치면 저장되고, 저장된 가격이 쉼표와 함께 채워져 있다', async () => {
    const api = createMemorySettingsApi();
    renderAt('/settings/menus', api);
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    const d = await sheet();
    const price = priceBox(d);
    expect(price).toHaveValue('80,000');
    await userEvent.clear(price);
    await userEvent.type(price, '90,000');
    await save(d);
    await closed();
    expect((await api.listMenus())[0]).toMatchObject({ name: '수분 관리', defaultPrice: 90000, version: 2 });
    expect(await rows()).toContain('수분 관리관리 60분 · 준비 10분 · 90,000원›');
  });

  it.each(['-5000', '1.5', '만원'])('가격 "%s"는 이유를 보이고 보내지 않는다', async (text) => {
    const api = createMemorySettingsApi();
    const sent: unknown[] = [];
    renderAt('/settings/menus', { ...api, addMenu: (input, o) => (sent.push(input), api.addMenu(input, o)) });
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    const d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await userEvent.type(priceBox(d), text);
    await save(d);
    expect(await within(d).findByText(PRICE_ERROR_TEXT)).toBeInTheDocument();
    expect(sent).toEqual([]);
    // 고치면 안내가 사라지고 저장된다.
    await userEvent.clear(priceBox(d));
    expect(within(d).queryByText(PRICE_ERROR_TEXT)).toBeNull();
    await userEvent.type(priceBox(d), '50000');
    await save(d);
    await closed();
    expect(sent).toEqual([expect.objectContaining({ defaultPrice: 50000 })]);
  });

  it('실제 서버로는 등록·고치기 본문에 defaultPrice를 담고, version·Idempotency-Key는 그대로 보낸다', async () => {
    const sent: { method: string; url: string; body: unknown; key: string | null }[] = [];
    const menu = { id: 'menu-1', name: '수분 관리', defaultDurationMin: 60, defaultPrepMin: 10, defaultCleanupMin: 10, defaultPrice: 80000, active: true, version: 3, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };
    const fetcher: Fetcher = async (url, init) => {
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      sent.push({ method, url, body, key: new Headers(init.headers).get('Idempotency-Key') });
      const payload = method === 'GET' ? { items: [menu] } : { ...menu, ...(body as object), version: 4 };
      return new Response(JSON.stringify(payload), { status: method === 'POST' ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
    };
    renderAt('/settings/menus', createHttpSettingsApi(createHttp(fetcher), 'shop-1'));
    await userEvent.click(await screen.findByRole('button', { name: /수분 관리/ }));
    let d = await sheet();
    await userEvent.clear(priceBox(d));
    await userEvent.type(priceBox(d), '85,000');
    await save(d);
    await closed();
    await userEvent.click(await screen.findByRole('button', { name: '메뉴 추가' }));
    d = await sheet();
    await userEvent.type(within(d).getByLabelText('이름'), '얼굴 관리');
    await userEvent.type(priceBox(d), '70000');
    await save(d);
    await closed();

    const patch = sent.find((r) => r.method === 'PATCH');
    expect(patch).toMatchObject({ url: '/api/shops/shop-1/menus/menu-1', body: { version: 3, defaultPrice: 85000 } });
    expect(patch?.key).toBeTruthy();
    const post = sent.find((r) => r.method === 'POST');
    expect(post).toMatchObject({ url: '/api/shops/shop-1/menus', body: { name: '얼굴 관리', defaultPrice: 70000 } });
    expect(post?.key).toBeTruthy();
  });
});
