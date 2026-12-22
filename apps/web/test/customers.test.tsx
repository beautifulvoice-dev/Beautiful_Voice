// C-03 수용 기준: 모바일 화면에서 등록 → 검색 → 수정. 데이터는 합성(절대 규칙 8).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CalendarApiProvider, createMemoryCalendarApi } from '@/features/calendar/api';
import { seedCalendar } from '@/features/calendar/mockData';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import { createMemoryCustomerApi, CustomerApiProvider, CustomerConflictError, type CustomerApi } from '@/features/customers/api';
import { createMemoryWalletApi, WalletApiProvider, type WalletApi } from '@/features/wallet/api';
import { HttpError, NetworkError } from '@/lib/http';
import { formatBirthdate, hangulInitials, shopToday, visitsOf, type Visit } from '@/features/customers/model';
import { routes } from '@/routes';
import { SEARCH_DELAY_MS } from '@/pages/customers/CustomersPage';
import { setTestWidth } from './setup';

function renderAt(path: string, api: CustomerApi = createMemoryCustomerApi()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <CustomerApiProvider value={api}>
        <RouterProvider router={router} />
      </CustomerApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

/** 목록 줄 글자(이름·번호) — 장식(aria-hidden)과 오른쪽 지갑 요약은 뺀다(지갑 요약은 따로 본다). */
const visibleText = (el: Element) =>
  [...el.childNodes].filter((n) => !(n instanceof Element && (n.getAttribute('aria-hidden') === 'true' || n.getAttribute('aria-label') === '지갑 요약')))
    .map((n) => n.textContent).join('');
const names = () => within(screen.getByRole('list', { name: '고객 목록' })).getAllByRole('link').map(visibleText);

const search = async (text: string) => {
  await screen.findByRole('list', { name: '고객 목록' });
  await userEvent.type(screen.getByRole('searchbox', { name: '고객 검색' }), text);
  await settle();
};
/** 검색창은 입력이 멈추고 SEARCH_DELAY_MS 뒤에 찾는다(QA-01) — 그만큼 기다리고 응답을 받는다. */
const settle = async () => {
  await act(() => new Promise((r) => setTimeout(r, SEARCH_DELAY_MS + 20)));
  await waitFor(() => expect(screen.queryByText('찾는 중…')).not.toBeInTheDocument());
};

describe('고객 목록·검색', () => {

  it('줄 오른쪽에 대표 횟수권 남은 횟수와 선불 잔액, 마이너스 잔액은 빨간 글자, 지갑이 비면 비운다(디자인 목록 줄)', async () => {
    renderAt('/customers');
    await screen.findByRole('list', { name: '고객 목록' });
    const row = (text: string) => screen.getAllByRole('link').find((l) => l.textContent?.includes(text))!;
    expect(within(row('010-0000-0001')).getByLabelText('지갑 요약')).toHaveTextContent('윤곽관리 10회권 6회320,000원');
    expect(within(row('010-0000-0003')).getByText('-30,000원')).toHaveClass('text-critical-text');
    expect(within(row('010-0000-0003')).getByTitle('등관리 3회권')).toHaveTextContent('등관리 3회권 -1회');
    expect(within(row('010-0000-0002')).queryByLabelText('지갑 요약')).toBeNull();
    expect(within(row('박지민')).queryByLabelText('지갑 요약')).toBeNull();
  });
  it('고객 수와, 같은 이름이면 "동명 n"을 보인다(W5 디자인)', async () => {
    renderAt('/customers');
    await screen.findByRole('list', { name: '고객 목록' });
    expect(screen.getByText('고객 4명')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '고객' }).previousElementSibling).toHaveTextContent('내 매장'); // 폰 제목 위 매장 이름
    expect(screen.getAllByText('동명 2')).toHaveLength(2); // 김하늘 두 명
  });

  it('이름으로 찾는다 — 띄어쓰기는 무시, 검색어는 주소에 남기지 않는다', async () => {
    const router = renderAt('/customers');
    await search('이 서윤');
    expect(names()).toEqual(['이서윤010-0000-0003']);
    expect(router.state.location.search).toBe('');
  });

  it('전화번호 일부로 찾는다', async () => {
    renderAt('/customers');
    await search('0002');
    expect(names()).toEqual(['김하늘010-0000-0002']);
  });

  it('검색 결과 없음과 불러오기 실패를 다르게 보여 준다', async () => {
    renderAt('/customers');
    await search('없는사람');
    expect(await screen.findByText('검색 결과가 없어요')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('고객 카드에서 뒤로 오면 검색이 유지된다', async () => {
    const router = renderAt('/customers');
    await search('서윤');
    await userEvent.click(screen.getByRole('link', { name: /이서윤/ }));
    await screen.findByRole('heading', { level: 1, name: '이서윤' });
    await router.navigate(-1);
    expect(await screen.findByRole('searchbox', { name: '고객 검색' })).toHaveValue('서윤');
    // 목록은 비동기로 다시 불러오므로 걸러진 결과가 올 때까지 기다린다.
    await waitFor(() => expect(names()).toEqual(['이서윤010-0000-0003']));
  });

  it('불러오기에 실패하면 다시 시도할 수 있다', async () => {
    const real = createMemoryCustomerApi();
    let fail = true;
    const api: CustomerApi = { ...real, listPage: (q, o) => (fail ? Promise.reject(new Error('offline')) : real.listPage(q, o)) };
    renderAt('/customers', api);
    expect(await screen.findByRole('alert')).toHaveTextContent('불러오지 못했어요');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('list', { name: '고객 목록' })).toBeInTheDocument();
  });
});

describe('검색창 — 한글 조합·기다렸다 찾기·목록 유지 (QA-01, 정본 M6-R11)', () => {
  const box = () => screen.getByRole('searchbox', { name: '고객 검색' });
  const spied = () => {
    const api = createMemoryCustomerApi();
    const calls: string[] = [];
    const real = api.listPage.bind(api);
    api.listPage = (q, o) => { calls.push(q); return real(q, o); };
    return { api, calls };
  };

  it('빠르게 치면 멈춘 뒤 마지막 검색어로 한 번만 찾는다', async () => {
    const { api, calls } = spied();
    renderAt('/customers', api);
    await screen.findByRole('list', { name: '고객 목록' });
    calls.length = 0;
    await userEvent.type(box(), '이서윤');
    expect(calls).toEqual([]);
    await settle();
    expect(calls).toEqual(['이서윤']);
    expect(names()).toEqual(['이서윤010-0000-0003']);
  });

  it('마지막 글자가 조합 중인 채로 멈춰도 찾고, 입력 칸 글자는 그대로다 (#267 리뷰 — 맥 크롬·안드로이드 한글 자판)', async () => {
    const { api, calls } = spied();
    renderAt('/customers', api);
    await screen.findByRole('list', { name: '고객 목록' });
    calls.length = 0;
    fireEvent.compositionStart(box());
    fireEvent.change(box(), { target: { value: '이서' } });
    await settle();
    expect(calls).toEqual(['이서']);
    expect(box()).toHaveValue('이서');
    fireEvent.change(box(), { target: { value: '이서윤' } });
    fireEvent.compositionEnd(box());
    await settle();
    expect(calls).toEqual(['이서', '이서윤']);
    expect(box()).toHaveValue('이서윤');
  });

  it('다시 찾는 동안 앞 목록을 그대로 두고 "찾는 중…"만 보인다', async () => {
    const api = createMemoryCustomerApi();
    const real = api.listPage.bind(api);
    let release: () => void = () => {};
    api.listPage = (q, o) => (q === '' ? real(q, o) : new Promise((done) => { release = () => done(real(q, o)); }));
    renderAt('/customers', api);
    await screen.findByRole('list', { name: '고객 목록' });
    const before = names();
    await userEvent.type(box(), '이서');
    await act(() => new Promise((r) => setTimeout(r, SEARCH_DELAY_MS + 20)));
    expect(await screen.findByText('찾는 중…')).toBeInTheDocument();
    expect(names()).toEqual(before);
    expect(screen.queryByText('불러오는 중…')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
    await act(async () => release());
    await waitFor(() => expect(names()).toEqual(['이서윤010-0000-0003']));
  });

  it('동네로 찾은 고객은 줄에 동네를 덧붙이고, 초성으로도 찾는다', async () => {
    renderAt('/customers');
    await search('가상구');
    expect(names()).toEqual(['이서윤010-0000-0003· 합성시 가상구']);
    await userEvent.clear(box());
    await search('ㅇㅅㅇ');
    expect(names()).toEqual(['이서윤010-0000-0003']);
  });

  it('초성 줄: 완성형만 초성으로, 띄어쓰기는 지운다', () => {
    expect(hangulInitials('감 경민')).toBe('ㄱㄱㅁ');
    expect(hangulInitials('Lee 2')).toBe('lee2');
  });
});

describe('고객 목록 줄 지갑 요약 — 상세 지갑과 맞추기 (#279 리뷰)', () => {
  const renderWith = (path: string, customers: CustomerApi, wallet: WalletApi) => {
    const router = createMemoryRouter(routes, { initialEntries: [path] });
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CustomerApiProvider value={customers}>
          <WalletApiProvider value={wallet}>
            <RouterProvider router={router} />
          </WalletApiProvider>
        </CustomerApiProvider>
      </SessionLoaderProvider>,
    );
  };
  const rowOf = (phone: string) => within(screen.getByRole('list', { name: '고객 목록' })).getAllByRole('link').find((l) => l.textContent?.includes(phone))!;

  it('지갑 칸이 요약을 다시 읽으면(열기·저장 뒤 — 저장하면 지갑 칸이 요약을 다시 읽는다) 그 값으로 목록 줄을 바꾼다, 목록은 다시 부르지 않는다', async () => {
    setTestWidth(1280);
    const customers = createMemoryCustomerApi({
      customers: [{ id: 'c1', name: '합성가', phone: '01000000001', memo: null, prepaidBalance: 1000, primaryPass: null }], visits: {},
    });
    let listed = 0;
    const counted: CustomerApi = { ...customers, listPage: (q, o) => (listed++, customers.listPage(q, o)) };
    const wallet = createMemoryWalletApi();
    renderWith('/customers/c1', counted, wallet);
    // 지갑 가짜 데이터 c1: 선불 320,000원, 대표 윤곽관리 10회권 6회
    await waitFor(() => expect(within(rowOf('010-0000-0001')).getByLabelText('지갑 요약')).toHaveTextContent('윤곽관리 10회권 6회320,000원'));
    expect(listed).toBe(1);
  });

  it('긴 횟수권 이름은 말줄임으로 자르고 요약 칸은 목록 너비의 절반까지만 쓴다', async () => {
    const long = '아주 긴 이름의 합성 전신 관리 프리미엄 스무 회 이용권';
    renderAt('/customers', createMemoryCustomerApi({
      customers: [{ id: 'a', name: '합성가', phone: '01000000011', memo: null, primaryPass: { name: long, remainingSessions: 20 } }], visits: {},
    }));
    const summary = within(await screen.findByRole('list', { name: '고객 목록' })).getByLabelText('지갑 요약');
    expect(summary).toHaveClass('max-w-[50%]', 'min-w-0');
    expect(within(summary).getByText(long)).toHaveClass('truncate');
    expect(within(summary).getByTitle(long)).toHaveTextContent('20회');
  });
});

describe('고객 목록 더 보기', () => {
  const many = (n: number, active = true) =>
    Array.from({ length: n }, (_, i) => ({
      id: `m${i}`, name: `합성${String(i).padStart(3, '0')}`, phone: null, memo: null, birthdate: null, address: null,
      neighborhood: null, version: 1, active, smsOptOut: false, phoneKind: null,
    }));

  it('처음 50명과 "50명+"를 보이고, 더 보기로 이어 붙이며 다 읽으면 버튼과 "+"가 사라진다', async () => {
    renderAt('/customers', createMemoryCustomerApi({ customers: many(70), visits: {} }));
    await waitFor(() => expect(names()).toHaveLength(50));
    expect(screen.getByText('고객 50명+')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '더 보기' }));
    await waitFor(() => expect(names()).toHaveLength(70));
    expect(names()[50]).toBe('합성050연락처 미등록');
    expect(screen.getByText('고객 70명')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
  });

  it('더 보기가 실패하면 보인 목록은 그대로 두고 다시 시도할 수 있다', async () => {
    const real = createMemoryCustomerApi({ customers: many(60), visits: {} });
    let fail = false;
    const api: CustomerApi = { ...real, listPage: (q, o) => (fail ? Promise.reject(new Error('offline')) : real.listPage(q, o)) };
    renderAt('/customers', api);
    await waitFor(() => expect(names()).toHaveLength(50));
    fail = true;
    await userEvent.click(screen.getByRole('button', { name: '더 보기' }));
    expect(await screen.findByText(/고객을 더 불러오지 못했어요/)).toBeInTheDocument();
    expect(names()).toHaveLength(50);
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    await waitFor(() => expect(names()).toHaveLength(60));
  });

  it('검색어를 바꾸면 더 본 고객을 버리고 첫 쪽부터 다시 읽는다', async () => {
    renderAt('/customers', createMemoryCustomerApi({ customers: many(70), visits: {} }));
    await waitFor(() => expect(names()).toHaveLength(50));
    await userEvent.click(screen.getByRole('button', { name: '더 보기' }));
    await waitFor(() => expect(names()).toHaveLength(70));
    await userEvent.type(screen.getByRole('searchbox', { name: '고객 검색' }), '합성06');
    await waitFor(() => expect(names()).toHaveLength(10));
    expect(screen.getByText('찾은 고객 10명')).toBeInTheDocument();
  });

  it('숨긴 고객 보기는 서버 거르기로 숨긴 고객만 쪽마다 받는다', async () => {
    const real = createMemoryCustomerApi({ customers: [...many(60), ...many(3, false).map((c, i) => ({ ...c, id: `x${i}`, name: `비활성${i}` }))], visits: {} });
    const asked: (boolean | undefined)[] = [];
    const api: CustomerApi = { ...real, listPage: (q, o) => (asked.push(o?.active), real.listPage(q, o)) };
    renderAt('/customers', api);
    await waitFor(() => expect(names()).toHaveLength(50));
    await userEvent.click(screen.getByRole('radio', { name: '숨긴 고객' }));
    await waitFor(() => expect(names()).toEqual(['비활성0연락처 미등록', '비활성1연락처 미등록', '비활성2연락처 미등록']));
    expect(screen.getByText('숨긴 고객 3명')).toBeInTheDocument();
    expect(asked).toEqual([true, false]);
  });
});

describe('고객 등록 시트 (W5 디자인 "+ 고객: 시트")', () => {
  it('"+ 고객"을 누르면 목록 위에 등록 시트가 열리고, 닫기(X)를 누르면 목록으로 돌아가며 검색어는 남는다', async () => {
    const router = renderAt('/customers');
    await search('김');
    await userEvent.click(screen.getByRole('link', { name: '+ 고객' }));
    const sheet = await screen.findByRole('dialog', { name: '고객 등록' });
    expect(router.state.location.pathname).toBe('/customers/new');
    // 목록은 시트 뒤에 그대로 있다(시트가 열리면 화면 읽기에서는 뒤를 가린다).
    expect(document.querySelector('ul[aria-label="고객 목록"]')).toHaveTextContent('김하늘');
    expect(within(sheet).getByLabelText('이름 (필수)')).toHaveValue('');

    // 창 안에서는 머리의 닫기(X)가 취소를 대신한다(멘토링 12/01).
    expect(within(sheet).queryByRole('button', { name: '취소' })).toBeNull();
    await userEvent.click(within(sheet).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.pathname).toBe('/customers');
    expect(screen.getByRole('searchbox', { name: '고객 검색' })).toHaveValue('김');
  });

  it('입력한 채 Escape로 닫으면 먼저 묻고, 계속 입력하면 남고 변경 버리기면 닫힌다(12/22 리허설 F1)', async () => {
    const router = renderAt('/customers/new');
    const sheet = await screen.findByRole('dialog', { name: '고객 등록' });
    await userEvent.type(within(sheet).getByLabelText('이름 (필수)'), '테스트-리허설');
    await userEvent.keyboard('{Escape}');
    const ask = await screen.findByRole('alertdialog', { name: '입력한 내용이 저장되지 않았어요. 닫을까요?' });
    await userEvent.click(within(ask).getByRole('button', { name: '계속 입력' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(within(screen.getByRole('dialog', { name: '고객 등록' })).getByLabelText('이름 (필수)')).toHaveValue('테스트-리허설');
    await waitFor(() => expect(within(screen.getByRole('dialog', { name: '고객 등록' })).getByLabelText('이름 (필수)')).toHaveFocus());
    expect(router.state.location.pathname).toBe('/customers/new');

    await userEvent.click(within(screen.getByRole('dialog', { name: '고객 등록' })).getByRole('button', { name: '닫기' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '변경 버리기' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.pathname).toBe('/customers');
  });

  it('시트에서 저장하면 그 고객 상세로 간다', async () => {
    const router = renderAt('/customers/new');
    const sheet = await screen.findByRole('dialog', { name: '고객 등록' });
    await userEvent.type(within(sheet).getByLabelText('이름 (필수)'), '최가람');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('heading', { level: 1, name: '최가람' })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/^\/customers\/c\d+$/u);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('저장 중에는 닫기(X)·Escape로 창이 닫히지 않고, 응답이 오면 한 번만 저장돼 상세로 간다(#159 리뷰)', async () => {
    const api = createMemoryCustomerApi();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow: CustomerApi = {
      ...api,
      create: async (input, o) => {
        calls += 1;
        await gate; // 응답이 늦다
        return api.create(input, o);
      },
    };
    const router = renderAt('/customers/new', slow);
    const sheet = await screen.findByRole('dialog', { name: '고객 등록' });
    await userEvent.type(within(sheet).getByLabelText('이름 (필수)'), '최가람');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(calls).toBe(1));

    const close = within(sheet).getByRole('button', { name: '닫기' });
    expect(close).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '고객 등록' })).toBeInTheDocument(); // 그대로 열려 있다
    expect(router.state.location.pathname).toBe('/customers/new');

    release();
    expect(await screen.findByRole('heading', { level: 1, name: '최가람' })).toBeInTheDocument();
    expect(calls).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();

    // 저장이 끝난 뒤 다시 연 창은 평소처럼 닫힌다("저장 중"이 남지 않음).
    await router.navigate('/customers/new');
    const again = await screen.findByRole('dialog', { name: '고객 등록' });
    await userEvent.click(within(again).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('고객 등록 → 검색 → 수정', () => {
  it('이름이 없으면 저장하지 않는다', async () => {
    renderAt('/customers/new');
    await userEvent.click(await screen.findByRole('button', { name: '저장' }));
    expect(screen.getByText('이름을 입력해 주세요.')).toBeInTheDocument();
  });

  it('등록하고, 목록에서 찾고, 전화번호를 고친다', async () => {
    const router = renderAt('/customers/new');
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '최가람');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('heading', { level: 1, name: '최가람' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '정보' })).toHaveTextContent('전화없음');

    await router.navigate('/customers');
    await search('가람');
    await userEvent.click(await screen.findByRole('link', { name: /최가람/ }));
    await userEvent.click(await screen.findByRole('link', { name: '정보 고치기' }));
    const phone = await screen.findByLabelText('전화번호');
    await userEvent.type(phone, '010-0000-12');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(screen.getByText(/전화번호 형식이 맞지 않아요/)).toBeInTheDocument();

    await userEvent.type(phone, '34');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('region', { name: '정보' })).toHaveTextContent('010-0000-1234');
  });

  it('같은 이름이 있으면 확인을 받고, 원장이 다른 고객이라 하면 따로 저장한다', async () => {
    const api = createMemoryCustomerApi();
    renderAt('/customers/new', api);
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '김하늘');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('같은 이름의 고객이 있어요');
    expect(within(alert).getAllByRole('listitem')).toHaveLength(2);
    expect(alert).toHaveFocus(); // 창 아래에 숨지 않게 경고로 옮긴다(QA-04)

    await userEvent.click(screen.getByRole('button', { name: '다른 고객이에요, 저장' }));
    expect(await screen.findByRole('heading', { level: 1, name: '김하늘' })).toBeInTheDocument();
    expect(await api.list('김하늘')).toHaveLength(3);
  });
});

describe('생년월일·거주지 (BEA-172, 명세 1 §2.3)', () => {
  // 생년월일은 캘린더와 같은 SEED 달력(멘토링 12/01) — 칸을 눌러 달력에서 날짜 버튼을 누른다(키보드 입력 없음).
  const dayButton = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return screen.findByRole('button', { name: new RegExp(`^${y}년 ${m}월 ${d}일`) });
  };
  const openBirthdate = async () => userEvent.click(await screen.findByRole('button', { name: /^생년월일 .*달력 열기/ }));

  it('등록할 때 넣으면 상세에 보이고, 목록 카드에는 보이지 않는다', async () => {
    const router = renderAt('/customers/new');
    // 빈 칸이면 달력은 이번 달(오늘이 마지막 날)에서 열린다 — 이번 달 1일을 고른다.
    const first = `${shopToday().slice(0, 7)}-01`;
    await userEvent.type(await screen.findByLabelText('이름 (필수)'), '최가람');
    await openBirthdate();
    await userEvent.click(await dayButton(first));
    expect(screen.getByRole('button', { name: /^생년월일 .*달력 열기/ })).toHaveTextContent(formatBirthdate(first));
    await userEvent.type(screen.getByLabelText('거주지'), '합성시 가상구');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    const info = await screen.findByRole('region', { name: '정보' });
    expect(info).toHaveTextContent(`생년월일${formatBirthdate(first)}`);
    expect(info).toHaveTextContent('거주지합성시 가상구');

    await router.navigate('/customers');
    await search('가람');
    expect(names()).toEqual(['최가람연락처 미등록']);
  });

  it('수정하면 저장된 생년월일의 달에서 달력이 열리고, 다른 날로 바꿀 수 있다', async () => {
    const api = createMemoryCustomerApi();
    renderAt('/customers/c3/edit', api);
    expect(await screen.findByRole('button', { name: /^생년월일 .*달력 열기/ })).toHaveTextContent('1992년 7월 15일');
    await openBirthdate();
    await userEvent.click(await dayButton('1992-07-20'));
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByRole('region', { name: '정보' });
    expect((await api.get('c3'))?.birthdate).toBe('1992-07-20');
  });

  it('수정에서 지우면 "없음"으로 돌아간다', async () => {
    renderAt('/customers/c3/edit');
    await openBirthdate();
    await userEvent.click(await screen.findByRole('button', { name: '지우기' }));
    expect(screen.getByRole('button', { name: /^생년월일 .*달력 열기/ })).toHaveTextContent('생년월일 고르기');
    await userEvent.clear(screen.getByLabelText('거주지'));
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    const info = await screen.findByRole('region', { name: '정보' });
    expect(info).toHaveTextContent('생년월일없음');
    expect(info).toHaveTextContent('거주지없음');
  });

  it('생년월일 달력은 오늘(매장 날짜)까지만 고를 수 있다', async () => {
    renderAt('/customers/new');
    await openBirthdate();
    const today = shopToday();
    const isDisabled = (el: HTMLElement) => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled');
    expect(isDisabled(await dayButton(today))).toBe(false);
    const tomorrow = new Date(`${today}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const next = tomorrow.toISOString().slice(0, 10);
    // 오늘이 달의 마지막 날이면 내일은 이 달력에 없다 — 같은 달일 때만 확인한다.
    if (next.slice(0, 7) === today.slice(0, 7)) expect(isDisabled(await dayButton(next))).toBe(true);
  });

  it('날짜 표시와 매장 날짜 계산', () => {
    expect(formatBirthdate('2000-01-05')).toBe('2000년 1월 5일');
    // 서울 자정 직후(UTC로는 전날 15시)는 서울 날짜로 센다.
    expect(shopToday(new Date('2026-11-20T15:30:00Z'))).toBe('2026-11-21');
  });
});

describe('동명이인 확인과 입력이 어긋나지 않는다 (#32 리뷰)', () => {
  it('확인 중에는 입력을 잠그고, 확인 뒤 이름·전화를 바꾸면 확인을 버린다', async () => {
    const real = createMemoryCustomerApi();
    let release = () => {};
    const api: CustomerApi = {
      ...real,
      checkSameName: (s) => new Promise((done) => (release = () => done(real.checkSameName(s)))),
    };
    renderAt('/customers/new', api);
    const name = await screen.findByLabelText('이름 (필수)');
    await userEvent.type(name, '김하늘');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(name).toBeDisabled();
    expect(screen.getByLabelText('전화번호')).toBeDisabled();

    release();
    expect(await screen.findByRole('alert')).toHaveTextContent('같은 이름의 고객이 있어요');
    await userEvent.type(screen.getByLabelText('전화번호'), '010');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('등록 시트 주소 (#79 리뷰)', () => {
  it('/customers/new/ 처럼 끝에 슬래시가 있어도 등록 시트가 열린다', async () => {
    renderAt('/customers/new/');
    expect(await screen.findByRole('dialog', { name: '고객 등록' })).toBeInTheDocument();
  });
});

describe('고객 상세: 정보·예약·방문 이력 (명세 3 2A-2.4)', () => {
  it('다가오는 예약과 지난 방문을 나눠, 원장이 표시한 상태 그대로 보인다. 웹은 시트 안 한 줄 — 지갑 → 기록 사항 → 예약 → 정보, 문자 칸 없음(D-1)', async () => {
    setTestWidth(1280);
    renderAt('/customers/c1');
    const upcoming = within(await screen.findByRole('list', { name: '다가오는 예약' })).getAllByRole('listitem');
    expect(upcoming).toHaveLength(1);
    const past = within(screen.getByRole('list', { name: '지난 방문' })).getAllByRole('listitem');
    // 디자인 D-2: 오른쪽 배지 없이 시각 옆 글자, 노쇼 행은 연한 빨강 표면
    expect(past.map((v) => v.textContent?.match(/· (완료|취소|노쇼)/)?.[1])).toEqual(['완료', '취소', '노쇼', '완료']);
    expect(past[2]).toHaveAttribute('data-status', 'no_show');
    expect(screen.getByRole('region', { name: '지갑' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '문자' })).toBeNull();
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label')).filter((n) => ['지갑', '기록 사항', '예약', '정보'].includes(n ?? '')))
      .toEqual(['지갑', '기록 사항', '예약', '정보']);
    expect(within(screen.getByRole('region', { name: '정보' })).getByText('보조 정보')).toBeInTheDocument();
    // 날짜는 캘린더와 같은 "11/24(화) 16:00" 형식
    expect(upcoming[0]!.textContent).toMatch(/^\d{1,2}\/\d{1,2}\([월화수목금토일]\) \d{2}:\d{2}/);
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('폰에서는 지갑·기록 탭이 먼저 보이고 기록 사항이 지갑 바로 아래다(정본 M6-R12·ST-M6-21)', async () => {
    setTestWidth(390);
    renderAt('/customers/c1');
    const tabs = await screen.findByRole('tablist');
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['지갑·기록', '예약', '정보', '문자']);
    expect(within(tabs).getByRole('tab', { name: '지갑·기록' })).toHaveAttribute('aria-selected', 'true');
    const wallet = await screen.findByRole('region', { name: '지갑' });
    const notes = await screen.findByRole('region', { name: '기록 사항' });
    expect(notes).toHaveTextContent('민감성 피부');
    expect(wallet.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(within(tabs).getByRole('tab', { name: '예약' }));
    expect(await screen.findByRole('list', { name: '다가오는 예약' })).toBeInTheDocument();
  });

  it('지난 방문에는 그 예약의 차감을, 차감취소된 것은 따로, 메뉴 없는 예약은 "메뉴 없음"으로 보인다(M6-R13·M6-R30)', async () => {
    setTestWidth(1280);
    renderAt('/customers/a', createMemoryCustomerApi({
      customers: [{ id: 'a', name: '합성가', phone: null, memo: null }],
      visits: { a: [
        { id: 'v1', startsAt: '2026-11-18T02:00:00Z', menu: '합성 관리', status: 'completed', deductions: [
          { entryId: 'e1', unitType: 'amount', passName: null, amount: 50000, cancelled: false },
          { entryId: 'e2', unitType: 'sessions', passName: '합성 10회권', amount: 1, cancelled: false },
        ] },
        { id: 'v2', startsAt: '2026-11-14T02:00:00Z', menu: '합성 관리', status: 'completed', deductions: [
          { entryId: 'e3', unitType: 'sessions', passName: '합성 5회권', amount: 1, cancelled: true },
        ] },
        { id: 'v3', startsAt: '2026-11-11T02:00:00Z', menu: null, status: 'cancelled' },
      ] },
    }));
    const past = within(await screen.findByRole('list', { name: '지난 방문' })).getAllByRole('listitem');
    expect(past[0]).toHaveTextContent('선불 50,000원 · 합성 10회권 1회 차감');
    expect(past[0]).not.toHaveTextContent('차감취소');
    expect(past[1]).toHaveTextContent('합성 5회권 1회 차감취소');
    expect(past[1]).toHaveTextContent('· 완료');
    expect(past[2]).toHaveTextContent('메뉴 없음');
    expect(past[2]).not.toHaveTextContent('차감');
    expect(screen.getByText('다가오는 예약이 없어요')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '예약' })).toHaveTextContent('다가오는 0 · 지난 3');
  });

  it('예정·지난 목록은 따로 읽어, 한쪽이 실패해도 다른 쪽은 보이고 실패한 쪽만 다시 불러온다("없어요"로 보이지 않음)', async () => {
    setTestWidth(1280);
    const memory = createMemoryCustomerApi();
    let failPast = true;
    const asked: string[] = [];
    const api: CustomerApi = { ...memory, listVisits: (id, scope, o) => {
      asked.push(scope);
      return scope === 'past' && failPast ? Promise.reject(new NetworkError()) : memory.listVisits(id, scope, o);
    } };
    renderAt('/customers/c1', api);
    expect(within(await screen.findByRole('list', { name: '다가오는 예약' })).getAllByRole('listitem')).toHaveLength(1);
    const region = screen.getByRole('region', { name: '예약' });
    await within(region).findByText(/지난 방문을 불러오지 못했어요/);
    expect(region).not.toHaveTextContent('예약·방문 이력이 없어요');
    expect(region).not.toHaveTextContent('지난 방문이 없어요');
    expect(region).toHaveTextContent('다가오는 1 · 지난 –');
    failPast = false;
    await userEvent.click(within(region).getByRole('button', { name: '다시 불러오기' }));
    expect(within(await screen.findByRole('list', { name: '지난 방문' })).getAllByRole('listitem')).toHaveLength(4);
    expect(asked.filter((s) => s === 'upcoming')).toHaveLength(1);
  });

  it('지난 방문이 많으면 더 보기로 이어 붙인다', async () => {
    setTestWidth(1280);
    const visits = Array.from({ length: 25 }, (_, i) => ({
      id: `p${i}`, startsAt: new Date(Date.UTC(2026, 9, 1 + i, 2)).toISOString(), menu: '합성 관리', status: 'completed' as const,
    }));
    renderAt('/customers/a', createMemoryCustomerApi({ customers: [{ id: 'a', name: '합성가', phone: null, memo: null }], visits: { a: visits } }));
    const list = await screen.findByRole('list', { name: '지난 방문' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(20);
    expect(screen.getByRole('region', { name: '예약' })).toHaveTextContent('지난 20+');
    await userEvent.click(within(screen.getByRole('region', { name: '예약' })).getByRole('button', { name: '더 보기' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: '지난 방문' })).getAllByRole('listitem')).toHaveLength(25));
    expect(screen.getByRole('region', { name: '예약' })).toHaveTextContent('지난 25');
  });

  it('없는 고객은 안내를 보여 준다', async () => {
    renderAt('/customers/nope');
    expect(await screen.findByText('없는 고객이에요')).toBeInTheDocument();
  });

  it('서버 when과 같이 나눈다: 지난 예약도 저절로 완료되지 않고(지난 목록에 예정 그대로), 되돌린 예약(무효)은 없다', () => {
    const v = (id: string, startsAt: string, status: Visit['status']): Visit => ({ id, startsAt, menu: '', status });
    const all = [
      v('past', '2026-11-18T02:00:00Z', 'scheduled'),
      v('undone', '2026-11-17T02:00:00Z', 'voided'),
      v('next', '2026-11-20T02:00:00Z', 'scheduled'),
      v('later', '2026-11-25T02:00:00Z', 'scheduled'),
      // ASSUMPTION(서버 #269와 같음): 앞으로 시각의 취소 예약은 두 목록 어디에도 없다 — PR 질문 후보.
      v('cancelledAhead', '2026-11-22T02:00:00Z', 'cancelled'),
    ];
    const now = Date.parse('2026-11-19T00:00:00Z');
    expect(visitsOf(all, 'upcoming', now).map((h) => h.id)).toEqual(['next', 'later']);
    expect(visitsOf(all, 'past', now).map((h) => [h.id, h.status, h.deductions])).toEqual([['past', 'scheduled', []]]);
  });
});

describe('숨긴 고객 (BEA-173, 정본 M6-R9·ST-M6-17)', () => {
  const seed = () => ({
    customers: [
      { id: 'a', name: '합성가', phone: '01000000011', memo: null },
      { id: 'b', name: '합성나', phone: null, memo: null, active: false },
    ],
    visits: {},
  });

  it('W5: 기본은 보이는 고객만, 숨긴 고객 칩을 누르면 숨긴 고객만', async () => {
    renderAt('/customers', createMemoryCustomerApi(seed()));
    await waitFor(() => expect(names()).toHaveLength(1));
    expect(names()[0]).toContain('합성가');
    expect(screen.getByText('고객 1명')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: '숨긴 고객' }));
    await waitFor(() => expect(names()[0]).toContain('합성나'));
    expect(names()).toHaveLength(1);
  });

  it('W6: ⋯ → 숨기기는 확인을 묻고, 숨기면 배지 숨김 + 예약 넣기 꺼짐, 되살리기로 되돌린다', async () => {
    setTestWidth(1280);
    renderAt('/customers/a', createMemoryCustomerApi(seed()));
    await screen.findByRole('heading', { level: 1, name: '합성가' });
    expect(screen.getByRole('button', { name: '예약 넣기' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '숨기기' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('숨겨도 예약과 지갑 기록은 그대로 남아요. 예약도 취소되지 않아요.');
    await userEvent.click(within(confirm).getByRole('button', { name: '숨기기' }));
    expect(await within(await screen.findByTestId('customer-pane')).findByText('숨김')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '예약 넣기' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '되살리기' }));
    await waitFor(() => expect(within(screen.getByTestId('customer-pane')).queryByText('숨김')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '예약 넣기' })).toBeEnabled();
  });

  it('QA-03: 등록·숨기기·되살리기 뒤 새로고침 없이 왼쪽 목록이 바뀐다, 다시 읽는 동안 목록은 그대로', async () => {
    setTestWidth(1280);
    const router = renderAt('/customers/new', createMemoryCustomerApi(seed()));
    const sheet = await screen.findByRole('dialog', { name: '고객 등록' });
    await userEvent.type(within(sheet).getByLabelText('이름 (필수)'), '합성다');
    await userEvent.click(within(sheet).getByRole('button', { name: '저장' }));
    await screen.findByRole('heading', { level: 1, name: '합성다' });
    await waitFor(() => expect(names().map((n) => n.slice(0, 3))).toEqual(expect.arrayContaining(['합성가', '합성다'])));

    await router.navigate('/customers/a');
    await screen.findByRole('heading', { level: 1, name: '합성가' });
    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '숨기기' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '숨기기' }));
    await waitFor(() => expect(names().some((n) => n.startsWith('합성가'))).toBe(false));
    expect(screen.queryByText('불러오는 중…')).toBeNull(); // 목록을 접지 않고 바꾼다

    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '되살리기' }));
    await waitFor(() => expect(names().some((n) => n.startsWith('합성가'))).toBe(true));
  });
});

describe('숨기기 확인 창의 예정 예약 경고 (정본 M6-R9·ST-M6-18)', () => {
  const hour = 3_600_000;
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
  const seed = (visits: Visit[]) => ({
    customers: [{ id: 'a', name: '합성가', phone: '01000000011', memo: null }],
    visits: { a: visits },
  });
  const openConfirm = async (api: CustomerApi) => {
    setTestWidth(1280);
    renderAt('/customers/a', api);
    await screen.findByRole('heading', { level: 1, name: '합성가' });
    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '숨기기' }));
    return screen.findByRole('alertdialog');
  };

  it('앞으로의 예정 예약만 세어 "예정 예약 N건이 남아 있습니다"를 보이고, 숨겨도 예약은 그대로다', async () => {
    const api = createMemoryCustomerApi(seed([
      { id: 'v1', startsAt: at(24 * hour), menu: '합성 관리', status: 'scheduled' },
      { id: 'v2', startsAt: at(48 * hour), menu: '합성 관리', status: 'scheduled' },
      { id: 'v3', startsAt: at(-24 * hour), menu: '합성 관리', status: 'scheduled' },
      { id: 'v4', startsAt: at(72 * hour), menu: '합성 관리', status: 'cancelled' },
    ]));
    const confirm = await openConfirm(api);
    expect(await within(confirm).findByText('예정 예약 2건이 남아 있습니다')).toBeInTheDocument();
    expect(confirm).toHaveTextContent('예약도 취소되지 않아요.');
    await userEvent.click(within(confirm).getByRole('button', { name: '숨기기' }));
    expect(await within(await screen.findByTestId('customer-pane')).findByText('숨김')).toBeInTheDocument();
    expect(await api.countUpcoming('a')).toEqual({ count: 2, more: false });
  });

  it('예정 예약이 없으면 경고 줄이 없다', async () => {
    const confirm = await openConfirm(createMemoryCustomerApi(seed([
      { id: 'v1', startsAt: at(-2 * hour), menu: '합성 관리', status: 'completed' },
    ])));
    await waitFor(() => expect(within(confirm).queryByText(/확인하는 중/)).not.toBeInTheDocument());
    expect(within(confirm).queryByText(/예정 예약/)).not.toBeInTheDocument();
  });

  it('100건을 넘으면 "N건 넘게", 못 읽으면 안내만 하고 숨기기는 된다', async () => {
    const many = createMemoryCustomerApi(seed([]));
    many.countUpcoming = async () => ({ count: 100, more: true });
    const confirm = await openConfirm(many);
    expect(await within(confirm).findByText('예정 예약 100건 넘게 남아 있습니다')).toBeInTheDocument();
    cleanup();

    const broken = createMemoryCustomerApi(seed([]));
    broken.countUpcoming = async () => { throw new Error('연결 실패'); };
    const confirm2 = await openConfirm(broken);
    expect(await within(confirm2).findByText('예정 예약 수를 확인하지 못했어요.')).toBeInTheDocument();
    await userEvent.click(within(confirm2).getByRole('button', { name: '숨기기' }));
    expect(await within(await screen.findByTestId('customer-pane')).findByText('숨김')).toBeInTheDocument();
  });
});

describe('숨기기 — 응답 유실·충돌 (#81 리뷰)', () => {
  const seed = () => ({ customers: [{ id: 'a', name: '합성가', phone: null, memo: null, version: 1 }], visits: {} });
  const deactivate = async () => {
    await userEvent.click(screen.getByRole('button', { name: '더보기' }));
    await userEvent.click(await screen.findByRole('button', { name: '숨기기' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '숨기기' }));
  };

  it.each([
    ['연결 끊김', new NetworkError()],
    ['502', new HttpError(502, 'BAD_GATEWAY')],
    ['504', new HttpError(504, 'GATEWAY_TIMEOUT')],
  ])('%s 후 다시 누르면 같은 Idempotency-Key로 보낸다', async (_label, error) => {
    setTestWidth(1280);
    const real = createMemoryCustomerApi(seed());
    const keys: (string | undefined)[] = [];
    let lose = true;
    const api: CustomerApi = {
      ...real,
      setActive: async (id, active, o) => {
        keys.push(o?.idempotencyKey);
        if (lose) {
          lose = false;
          throw error;
        }
        return real.setActive(id, active, o);
      },
    };
    renderAt('/customers/a', api);
    await screen.findByRole('heading', { level: 1, name: '합성가' });
    await deactivate();
    expect(await screen.findByRole('alert')).toHaveTextContent('바꾸지 못했어요');
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '숨기기' }));
    expect(await within(await screen.findByTestId('customer-pane')).findByText('숨김')).toBeInTheDocument();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('되살리는 동안 더보기 메뉴를 열 수 없다', async () => {
    setTestWidth(1280);
    const real = createMemoryCustomerApi(seed());
    await real.setActive('a', false);
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const api: CustomerApi = {
      ...real,
      setActive: async (id, active, options) => {
        attempts += 1;
        await pending;
        return real.setActive(id, active, options);
      },
    };

    renderAt('/customers/a', api);
    await within(await screen.findByTestId('customer-pane')).findByText('숨김');
    const menu = screen.getByRole('button', { name: '더보기' });
    await userEvent.click(menu);
    await userEvent.click(await screen.findByRole('button', { name: '되살리기' }));
    expect(menu).toBeDisabled();
    await userEvent.click(menu);
    expect(menu).toHaveAttribute('aria-expanded', 'false');
    expect(attempts).toBe(1);

    release();
    await waitFor(() => expect(screen.getByRole('button', { name: '예약 넣기' })).toBeEnabled());
    expect(screen.getByRole('button', { name: '더보기' })).toBeEnabled();
  });

  it('version 충돌이면 최신 고객을 다시 읽어 보여 주고 알린다(다른 기기에서 이미 숨긴 경우)', async () => {
    setTestWidth(1280);
    const real = createMemoryCustomerApi(seed());
    const api: CustomerApi = {
      ...real,
      setActive: async (id) => {
        await real.setActive(id, false); // 다른 기기에서 먼저 바꿈
        throw new CustomerConflictError();
      },
    };
    renderAt('/customers/a', api);
    await screen.findByRole('heading', { level: 1, name: '합성가' });
    await deactivate();
    expect(await screen.findByRole('alert')).toHaveTextContent('다른 곳에서 이 고객이 바뀌어 최신 상태를 다시 불러왔어요');
    expect(await within(await screen.findByTestId('customer-pane')).findByText('숨김')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

describe('W6 예약 넣기', () => {
  it('고객 상세의 예약 넣기는 캘린더의 예약 넣기를 그 고객으로 채워 연다', async () => {
    setTestWidth(1280);
    const router = createMemoryRouter(routes, { initialEntries: ['/customers/c3'] });
    render(
      <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
        <CalendarApiProvider value={createMemoryCalendarApi(seedCalendar('2026-11-18'))}>
          <CustomerApiProvider value={createMemoryCustomerApi()}>
            <RouterProvider router={router} />
          </CustomerApiProvider>
        </CalendarApiProvider>
      </SessionLoaderProvider>,
    );
    await screen.findByRole('heading', { level: 1, name: '이서윤' });
    await userEvent.click(screen.getByRole('button', { name: '예약 넣기' }));
    const sheet = await screen.findByRole('dialog', { name: '예약 넣기' });
    expect(router.state.location.pathname).toBe('/calendar');
    expect(within(sheet).getByPlaceholderText('이름 두 글자')).toHaveValue('이서윤');
    expect(router.state.location.state).toBeNull(); // 다시 열리지 않게 지움
  });
});
