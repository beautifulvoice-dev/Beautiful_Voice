import { act, render as renderView, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { HomePage } from '@/features/cards/api';
import { HttpError, NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { setTestWidth } from './setup';

function render(view: Parameters<typeof renderView>[0]) {
  return renderView(<MemoryRouter>{view}</MemoryRouter>);
}

// 홈 목록에는 예약·문의 카드(F01)도 섞인다 — 완료·보완 카드만 이름 칸이 있다.
const nameOf = (item: HomePage['items'][number]) => ('customerName' in item ? item.customerName : undefined);
// D-133: 완료 카드 핵심 버튼도 [수락]. 확인 창의 [수락]과 헷갈리지 않게 상세 칸 안에서 찾는다.
const button = () => within(screen.getByRole('complementary', { name: /카드 상세/ })).getByRole('button', { name: '수락' });
async function open(name: string, user = userEvent.setup()) {
  await user.click(await screen.findByRole('button', { name: new RegExp(name) }));
  await screen.findByRole('complementary', { name: /카드 상세/ });
  return user;
}

it('목록은 받은 순서로 보이고 행을 열면 상세에서 미리 보기를 보여 준다', async () => {
  const api = createMockActions();
  render(<CompletionHomePreview api={api} />);
  const queue = screen.getByRole('region', { name: /내가 허가할 일/ });
  await screen.findByRole('button', { name: /고객A/ });
  const rows = within(queue).getAllByRole('button');
  // 보완 카드(G·H·I)도 같은 우선순위·시각 순서로 섞여 보인다(S6-12).
  expect(rows.map((row) => row.textContent?.match(/고객[A-I]/)?.[0]))
    .toEqual(['고객G', '고객H', '고객I', '고객A', '고객B', '고객C', '고객D', '고객E', '고객F']);
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  await open('고객A');
  // 선택한 카드: 연보라 바탕 + 1px 브랜드 테두리 역할 토큰(통합 디자인 명세 #d4c9f7)
  expect(screen.getByRole('button', { name: /고객A/, expanded: true })).toHaveClass('bg-brand-weak', 'ring-brand-line');
  expect(await screen.findByText(/고객A님, 오늘/)).toBeInTheDocument();
  expect(screen.getByLabelText('고객 이름')).toHaveValue('고객A');
  expect(screen.getByText('메뉴 불일치')).toBeInTheDocument();
});

it('폰에서 상세를 연 뒤 목록으로 돌아오면 골랐던 카드에 초점이 돌아온다', async () => {
  setTestWidth(375);
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객A');
  expect(screen.queryByRole('region', { name: /내가 허가할 일/ })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '목록으로' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /고객A/ })).toHaveFocus());
});

it('PC에서 연 카드를 다시 누르거나 Esc를 누르면 상세가 닫히고 그 카드에 초점이 돌아온다(사용자 QA U08)', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객A');
  await user.click(screen.getByRole('button', { name: /고객A/, expanded: true }));
  expect(screen.getByRole('button', { name: /고객A/ })).toHaveAttribute('aria-expanded', 'false');
  await open('고객A');
  expect(screen.getByRole('button', { name: /고객A/ })).toHaveAttribute('aria-expanded', 'true');
  await user.keyboard('{Escape}');
  expect(screen.getByRole('button', { name: /고객A/ })).toHaveAttribute('aria-expanded', 'false');
  await waitFor(() => expect(screen.getByRole('button', { name: /고객A/ })).toHaveFocus());
});

it('상세의 입력칸에서 누른 Esc로는 상세를 닫지 않는다 — 고치던 값이 사라지지 않게', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객A');
  await user.click(screen.getByLabelText('고객 이름'));
  await user.keyboard('{Escape}');
  expect(screen.getByRole('button', { name: /고객A/ })).toHaveAttribute('aria-expanded', 'true');
});

it('다음 쪽이 실패하면 기존 목록을 유지하고 같은 커서로 이어 본 뒤 자동 갱신에도 새 쪽을 유지한다', async () => {
  const api = createMockActions();
  const initial = await api.list();
  const items = ['고객A', '고객B', '고객C'].map((name) => initial.items.find((item) => nameOf(item) === name)!);
  let failNext = true;
  const list = vi.spyOn(api, 'list').mockImplementation(async (cursor) => {
    if (!cursor) return { items: items.slice(0, 2), nextCursor: 'next-page' };
    if (failNext) { failNext = false; throw new Error('temporary'); }
    return { items: items.slice(1), nextCursor: null };
  });
  render(<CompletionHomePreview api={api} />);
  const user = userEvent.setup();
  const more = () => screen.findByRole('button', { name: '더 보기' });
  await user.click(await more());
  expect(await screen.findByText('다음 카드를 불러오지 못했어요.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /고객A/ })).toBeInTheDocument();
  await user.click(await more());
  expect(await screen.findByRole('button', { name: /고객C/ })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: /고객B/ })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(list.mock.calls).toEqual([[], ['next-page'], ['next-page'], [], ['next-page']]);
  expect(screen.getByRole('button', { name: /고객C/ })).toBeInTheDocument();
});

it('자동 갱신의 두 번째 쪽이 실패해도 열어 둔 카드와 이전 목록을 유지한다', async () => {
  const api = createMockActions();
  const { items } = await api.list();
  const [first, second] = ['고객A', '고객B'].map((name) => items.find((item) => nameOf(item) === name)!);
  let failNext = false;
  vi.spyOn(api, 'list').mockImplementation(async (cursor) => {
    if (!cursor) return { items: [first], nextCursor: 'second' };
    if (failNext) throw new HttpError(503, 'UNAVAILABLE');
    return { items: [second], nextCursor: null };
  });
  render(<CompletionHomePreview api={api} />);
  await userEvent.click(await screen.findByRole('button', { name: '더 보기' }));
  await open('고객B');
  failNext = true;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(await screen.findByText('최신 목록을 불러오지 못했어요.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /고객B/ })).toBeInTheDocument();
  expect(screen.getByLabelText('고객 이름')).toHaveValue('고객B');
});

it('승인 미리 보기 실패 중에는 수락를 막고 재시도가 성공하면 허용한다', async () => {
  const api = createMockActions();
  vi.spyOn(api, 'preview').mockRejectedValueOnce(new HttpError(503, 'UNAVAILABLE'));
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객A');
  expect(await screen.findByText('문자를 불러오지 못했어요')).toBeInTheDocument();
  expect(button()).toBeDisabled();
  await user.click(button());
  expect(resolve).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '다시 시도' }));
  await waitFor(() => expect(button()).toBeEnabled());
});

it('앞 회차 차감이 남아 있으면 상세의 차감안에 경고를 보인다', async () => {
  const api = createMockActions();
  const preview = api.preview;
  vi.spyOn(api, 'preview').mockImplementation(async (...args) => {
    const result = await preview(...args);
    return { ...result, warnings: [...result.warnings, { code: 'DUPLICATE_DEDUCTION' }] };
  });
  render(<CompletionHomePreview api={api} />);
  await open('고객A');
  expect(await screen.findByText('중복 차감 주의 · 앞 회차 차감이 남아 있어요')).toBeInTheDocument();
});

it('확인한 차감안으로 한 장만 수락하고 그 카드를 목록에서 뺀다', async () => {
  const api = createMockActions();
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객A');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  await waitFor(() => expect(screen.queryByRole('button', { name: /고객A/ })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: /고객B/ })).toBeInTheDocument();
  expect(resolve.mock.calls[0]?.[1]).toMatchObject({
    cardVersion: 1, customerVersion: 1, action: 'approve', completionStep: 'all', expectedDeduction: { instrument: 'pass', quantity: 1 },
  });
  expect(resolve.mock.calls[0]?.[2]).toBeTruthy();
});

// M8-R9·D-139·D-152(AC-M8-4): 밤(매장 시간대 21:00~08:00)에 수락하면 사후 문자는 다음 08:00에 나간다 — 수락 직후 안내 문구만 바뀐다.
// 자정 전 수락은 "내일", 자정 뒤 수락은 "오늘" 08:00이다.
it.each([
  ['20:59', '2026-12-09T11:59:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 사후 문자를 보낼 준비를 했어요.'],
  ['21:00', '2026-12-09T12:00:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 내일 오전 8:00에 사후 문자를 보내요.'],
  ['23:59', '2026-12-09T14:59:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 내일 오전 8:00에 사후 문자를 보내요.'],
  ['00:00', '2026-12-09T15:00:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 오늘 오전 8:00에 사후 문자를 보내요.'],
  ['07:59', '2026-12-09T22:59:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 오늘 오전 8:00에 사후 문자를 보내요.'],
  ['08:00', '2026-12-09T23:00:00Z', '예약을 완료했어요 · 윤곽 관리 10회권 1회 차감 · 남은 5회. 사후 문자를 보낼 준비를 했어요.'],
])('매장 시각 %s(%s)에 수락하면 "%s"로 안내한다', async (_clock, now, text) => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(now) });
  try {
    render(<CompletionHomePreview api={createMockActions()} />);
    const user = await open('고객A', userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
    await waitFor(() => expect(button()).toBeEnabled());
    await user.click(button());
    expect(await screen.findByRole('status')).toHaveTextContent(text);
  } finally {
    vi.useRealTimers();
  }
});

it('409 뒤 새 차감안을 보여 주고 두 번째 수락를 새 키로 보낸다', async () => {
  const api = createMockActions();
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객B');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alert')).toHaveTextContent('차감안이 바뀌었어요');
  expect(await screen.findByText(/고객B님.*40,000원/)).toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
  await user.click(button());
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  expect(resolve.mock.calls[1]?.[1].expectedDeduction).toEqual({ instrument: 'prepaid', quantity: 40000 });
  expect(resolve.mock.calls[1]?.[2]).not.toEqual(resolve.mock.calls[0]?.[2]);
});

it('선택이 필요한 카드는 차감 방법을 정한 뒤에만 수락할 수 있다', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객C');
  expect(button()).toBeDisabled();
  await user.click(screen.getByLabelText('차감 방법'));
  await user.click(await screen.findByRole('option', { name: /차감 안 함/ }));
  await waitFor(() => expect(button()).toBeEnabled());
});

it('버전 충돌은 목록을 다시 읽고 변경 안내를 남긴다', async () => {
  const api = createMockActions();
  const list = vi.spyOn(api, 'list');
  vi.spyOn(api, 'resolve').mockRejectedValue(new HttpError(409, 'VERSION_CONFLICT'));
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객A');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alert')).toHaveTextContent('최신 상태를 다시 확인해 주세요');
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
});

it('폰에서 번호가 충돌하면 상세에 이유를 표시하고 입력을 유지한다', async () => {
  setTestWidth(375);
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객A');
  const phone = screen.getByLabelText('전화번호');
  await user.clear(phone);
  await user.type(phone, '010-0000-0009');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('같은 번호의 고객이 있어요');
  expect(phone).toHaveValue('010-0000-0009');
  expect(screen.getByRole('button', { name: '목록으로' })).toBeVisible();
});

it('번호 충돌은 카드를 유지하고 예약이 바뀐 카드는 실패 안내 후 뺀다', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객A');
  const phone = screen.getByLabelText('전화번호');
  await user.clear(phone);
  await user.type(phone, '010-0000-0009');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alert')).toHaveTextContent('같은 번호의 고객이 있어요');
  expect(screen.getByRole('button', { name: /고객A/ })).toBeInTheDocument();
  await open('고객F', user);
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alert')).toHaveTextContent('예약이 바뀌어 처리하지 못했어요');
  await waitFor(() => expect(screen.queryByRole('button', { name: /고객F/ })).not.toBeInTheDocument());
});

it('번호 칸을 비우면 번호를 지우지 않도록 customerPhone을 보내지 않고, 입력 중에는 미리 보기를 글자마다 부르지 않는다', async () => {
  const api = createMockActions();
  const preview = vi.spyOn(api, 'preview');
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객A');
  await waitFor(() => expect(button()).toBeEnabled());
  const before = preview.mock.calls.length;
  await user.clear(screen.getByLabelText('전화번호'));
  expect(screen.getByText('비워 두면 저장된 번호를 그대로 써요.')).toBeInTheDocument();
  await user.type(screen.getByLabelText('고객 이름'), '합성');
  await waitFor(() => expect(button()).toBeEnabled());
  expect(preview.mock.calls.length - before).toBeLessThanOrEqual(2);
  await user.click(button());
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  expect(resolve.mock.calls[0]?.[1].customerPhone).toBeUndefined(); // JSON으로 보낼 때 빠진다(null 아님)
});

it('평소엔 [변경]만 보이고, 금액을 비우면 수락할 수 없으며 0을 적으면 차감 안 함으로 바뀐다', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객B');
  expect(screen.queryByLabelText('차감 방법')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '변경' }));
  expect(screen.getByLabelText('차감 방법')).toHaveTextContent('선불금 (현재 20,000원)');
  const amount = screen.getByLabelText('차감 금액');
  expect(amount).toHaveValue('30000');
  await user.clear(amount);
  expect(await screen.findByText('수량을 적어 주세요. 0을 적으면 차감하지 않아요.')).toBeInTheDocument();
  expect(button()).toBeDisabled();
  await user.type(screen.getByLabelText('차감 금액'), '0');
  expect(screen.getByLabelText('차감 방법')).toHaveTextContent('차감 안 함 (일반 방문)');
  expect(screen.queryByLabelText('차감 금액')).not.toBeInTheDocument();
  await waitFor(() => expect(button()).toBeEnabled());
});

it('고른 횟수권의 잔여보다 많이 적어도 수락할 수 있고 잔액 부족을 횟수로 경고한다', async () => {
  const api = createMockActions();
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객A');
  await user.click(screen.getByRole('button', { name: '변경' }));
  const sessions = screen.getByLabelText('차감 횟수');
  await user.clear(sessions);
  await user.type(sessions, '7');
  expect(await screen.findByText('잔액 부족 · 차감 후 -1회')).toBeInTheDocument();
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  expect(resolve.mock.calls[0]?.[1].walletOverride).toMatchObject({ instrument: 'pass', sessions: 7 });
});

it('1,000만 원을 넘는 금액은 한 번 확인한 뒤에만 수락한다', async () => {
  const api = createMockActions();
  const resolve = vi.spyOn(api, 'resolve');
  render(<CompletionHomePreview api={api} />);
  const user = await open('고객B');
  await user.click(screen.getByRole('button', { name: '변경' }));
  const amount = screen.getByLabelText('차감 금액');
  await user.clear(amount);
  await user.type(amount, '10000001');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('10,000,001원 차감이 맞나요?');
  expect(resolve).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '수락' }));
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  expect(resolve.mock.calls[0]?.[1].walletOverride).toEqual({ instrument: 'prepaid', amount: 10_000_001 });
});

it('큰 값 확인창에서 Esc로 취소하면 확인창만 닫히고 상세와 고친 값은 남는다(#374 리뷰)', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  const user = await open('고객B');
  await user.click(screen.getByRole('button', { name: '변경' }));
  const amount = screen.getByLabelText('차감 금액');
  await user.clear(amount);
  await user.type(amount, '10000001');
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
  await screen.findByRole('alertdialog');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  expect(screen.getByRole('complementary', { name: /카드 상세/ })).toBeInTheDocument();
  expect(screen.getByLabelText('차감 금액')).toHaveValue('10000001');
});

it('메뉴가 없는 예약은 "null" 없이 시각과 관리 완료만 보인다', async () => {
  render(<CompletionHomePreview api={createMockActions()} />);
  await open('고객F');
  expect(await screen.findByText(/고객F님, 오늘 받으신 관리 안내예요/)).toBeInTheDocument();
  expect(screen.queryByText(/null/)).not.toBeInTheDocument();
});

it('대기 중인 카드가 없으면 빈 상태를 표시한다', async () => {
  const api = createMockActions();
  vi.spyOn(api, 'list').mockResolvedValue({ items: [], nextCursor: null });
  render(<CompletionHomePreview api={api} />);
  expect(await screen.findByText('대기 중인 완료 카드가 없어요')).toBeInTheDocument();
});

describe('S6-12 보완 카드·홈 표시(QA#9·10·15·17·18)', () => {
  it('[빈칸 채우기] 카드는 승인한 차감을 보여 주고 번호를 넣어야 보낼 수 있으며, 보내면 목록에서 빠진다', async () => {
    const api = createMockActions();
    const fillIn = vi.spyOn(api, 'fillIn');
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객G');
    const panel = screen.getByRole('complementary', { name: '보완 카드 상세' });
    expect(panel).toHaveTextContent('연락처 채우기');
    expect(panel).toHaveTextContent('전화번호가 없어 사후 문자를 아직 못 보냈어요.');
    expect(panel).toHaveTextContent('선불금 30,000원 차감 · 잔액 20,000원');
    const send = within(panel).getByRole('button', { name: '사후 문자 보내기' });
    expect(send).toBeDisabled();
    await user.type(within(panel).getByLabelText('전화번호'), '010-0000-0201');
    await user.click(send);
    expect(fillIn).toHaveBeenCalledWith(expect.any(String),
      { action: 'submit_fill_in', cardVersion: 1, customerVersion: 1, customerPhone: '010-0000-0201' }, expect.any(String));
    expect(await screen.findByRole('status')).toHaveTextContent('사후 문자를 보낼 준비를 했어요.');
    await waitFor(() => expect(screen.queryByRole('button', { name: /고객G/ })).not.toBeInTheDocument());
  });

  it('다른 고객이 쓰는 번호면 카드에 남아 안내한다', async () => {
    render(<CompletionHomePreview api={createMockActions()} />);
    const user = await open('고객G');
    const panel = screen.getByRole('complementary', { name: '보완 카드 상세' });
    await user.type(within(panel).getByLabelText('전화번호'), '01000000009');
    await user.click(within(panel).getByRole('button', { name: '사후 문자 보내기' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('다른 고객이 쓰는 번호예요');
  });

  it('[다시 보내기]는 승인한 문자와 새 번호(하이픈)를 보여 주고, 병합 선택 카드는 합치기 버튼을 준다', async () => {
    render(<CompletionHomePreview api={createMockActions()} />);
    const user = await open('고객H');
    let panel = screen.getByRole('complementary', { name: '보완 카드 상세' });
    expect(panel).toHaveTextContent('받는 번호 010-0000-0042');
    expect(panel).toHaveTextContent('고객H님, 오늘 윤곽 관리 고맙습니다.');
    expect(within(panel).getByRole('button', { name: '새 번호로 보내기' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: /고객I/ }));
    panel = screen.getByRole('complementary', { name: '보완 카드 상세' });
    expect(panel).toHaveTextContent('고객J(010-0000-0043) 고객과 번호가 같아요.');
    expect(within(panel).getByRole('button', { name: '고객J 님과 합치기' })).toBeEnabled();
  });

  it('병합 선택 카드에서 확인 뒤 합치면 카드가 닫히고 알린다 — 되돌릴 수 없다고 먼저 묻는다(정본 M6-R10)', async () => {
    const api = createMockActions();
    const merge = vi.spyOn(api, 'mergeCustomers');
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객I');
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    const dialog = await screen.findByRole('alertdialog', { name: '고객J(010-0000-0043) 고객과 합칠까요?' });
    expect(dialog).toHaveTextContent('되돌릴 수 없어요.');
    await user.click(within(dialog).getByRole('button', { name: '합치기' }));
    expect(await screen.findByText('고객J 님으로 합쳤어요. 완료 카드는 고객J 님 이름으로 다시 보여요.')).toBeInTheDocument();
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0]![0]).toMatchObject({ kind: 'choice', category: 'merge_customers' });
    await waitFor(() => expect(screen.queryByRole('button', { name: /고객I/ })).toBeNull());
  });

  it('카드가 생긴 뒤 고객이 바뀌었으면(TARGET_CHANGED) 합치지 않았다고 알리고 카드를 닫는다', async () => {
    const api = createMockActions();
    vi.spyOn(api, 'mergeCustomers').mockRejectedValue(new HttpError(409, 'TARGET_CHANGED'));
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객I');
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '합치기' }));
    expect(await screen.findByText('카드가 생긴 뒤 고객 정보가 바뀌어 합치지 않았어요. 고객 화면에서 확인해 주세요.')).toBeInTheDocument();
  });

  it('응답을 못 받고 다시 합치면 같은 version·같은 키로 보낸다 — 남는 고객 version은 처음 한 번만 읽는다(#291 리뷰)', async () => {
    const api = createMockActions();
    const readVersion = vi.spyOn(api, 'mergeTargetVersion').mockResolvedValueOnce(5).mockResolvedValue(6);
    const merge = vi.spyOn(api, 'mergeCustomers').mockRejectedValueOnce(new NetworkError());
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객I');
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '합치기' }));
    expect(await screen.findByText('합친 결과를 확인하지 못했어요. 다시 눌러 주세요.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '합치기' }));
    expect(await screen.findByText('고객J 님으로 합쳤어요. 완료 카드는 고객J 님 이름으로 다시 보여요.')).toBeInTheDocument();
    expect(readVersion).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledTimes(2);
    expect(merge.mock.calls[1]![1]).toBe(5);
    expect(merge.mock.calls[1]![2]).toBe(merge.mock.calls[0]![2]);
  });

  it('카드가 이미 닫혔으면(INVALID_TRANSITION) 알리고 카드를 닫는다', async () => {
    const api = createMockActions();
    // 다른 곳에서 이미 처리돼 서버에선 카드가 닫혔다 → 목록을 다시 받으면 없다
    const closeElsewhere = api.mergeCustomers.bind(api);
    vi.spyOn(api, 'mergeCustomers').mockImplementation(async (...args) => {
      await closeElsewhere(...args);
      throw new HttpError(409, 'INVALID_TRANSITION');
    });
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객I');
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '합치기' }));
    expect(await screen.findByText('이미 처리된 카드예요. 목록을 새로 불러왔어요.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /고객I/ })).toBeNull());
  });

  it('남는 고객 version을 읽지 못하면 확인 창 없이 불러오기 실패로 알린다', async () => {
    const api = createMockActions();
    vi.spyOn(api, 'mergeTargetVersion').mockRejectedValue(new NetworkError());
    const merge = vi.spyOn(api, 'mergeCustomers');
    render(<CompletionHomePreview api={api} />);
    const user = await open('고객I');
    await user.click(screen.getByRole('button', { name: '고객J 님과 합치기' }));
    expect(await screen.findByText('합칠 고객을 불러오지 못했어요. 다시 시도해 주세요.')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(merge).not.toHaveBeenCalled();
  });

  it('승인 전 카드는 "수락하면 관리 완료"로 쓰고 번호는 하이픈으로 보인다', async () => {
    render(<CompletionHomePreview api={createMockActions()} />);
    await open('고객A');
    const panel = screen.getByRole('complementary', { name: '완료 카드 상세' });
    expect(panel).toHaveTextContent('수락하면 관리 완료');
    await waitFor(() => expect(within(panel).getByLabelText('전화번호')).toHaveValue('010-0000-0000'));
  });

  it('지갑 조회가 실패해도 저장된 번호와 승인 미리 보기는 표시한다', async () => {
    const api = createMockActions();
    vi.spyOn(api, 'wallet').mockRejectedValue(new HttpError(503, 'UNAVAILABLE'));
    render(<CompletionHomePreview api={api} />);
    await open('고객A');
    expect(await screen.findByText('지갑을 불러오지 못했어요.')).toBeInTheDocument();
    expect(screen.getByLabelText('전화번호')).toHaveValue('010-0000-0000');
    expect(await screen.findByText(/고객A님, 오늘/)).toBeInTheDocument();
  });

  it('번호 조회가 실패해도 지갑 요약에서 선불금 안내를 표시한다', async () => {
    const api = createMockActions();
    vi.spyOn(api, 'phone').mockRejectedValue(new HttpError(503, 'UNAVAILABLE'));
    vi.spyOn(api, 'wallet').mockResolvedValue({ passes: [], prepaidBalance: 20_000 });
    render(<CompletionHomePreview api={api} />);
    await open('고객F');
    expect(await screen.findByText('저장된 전화번호를 불러오지 못했어요.')).toBeInTheDocument();
    expect(await screen.findByText(/선불금에서 뺄 금액을 몰라/)).toBeInTheDocument();
  });

  it('선불금이 있는데 차감이 생략되면 이유를 보여 준다', async () => {
    const api = createMockActions();
    vi.spyOn(api, 'wallet').mockResolvedValue({ passes: [], prepaidBalance: 20_000 });
    render(<CompletionHomePreview api={api} />);
    await open('고객F');
    const panel = screen.getByRole('complementary', { name: '완료 카드 상세' });
    expect(await within(panel).findByText(/예약에 메뉴가 없어 선불금에서 뺄 금액을 몰라 차감을 생략했어요/)).toBeInTheDocument();
  });

  it.each(['고객A', '고객G'])('%s 편집은 목록 조회 실패와 최신 버전 갱신 뒤에도 처음 본 버전을 사용한다', async (name) => {
    const api = createMockActions();
    const list = vi.spyOn(api, 'list');
    const preview = vi.spyOn(api, 'preview');
    const fillIn = vi.spyOn(api, 'fillIn').mockRejectedValue(new HttpError(409, 'VERSION_CONFLICT'));
    render(<CompletionHomePreview api={api} />);
    const user = await open(name);
    const editingCompletion = name === '고객A';
    const input = screen.getByLabelText(editingCompletion ? '고객 이름' : '전화번호');
    const typed = editingCompletion ? '고친 이름' : '010-0000-0201';
    await user.clear(input);
    await user.type(input, typed);
    list.mockRejectedValueOnce(new Error('temporary'));
    const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });
    await focus();
    expect(await screen.findByText('최신 목록을 불러오지 못했어요.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(name), expanded: true })).toBeInTheDocument();
    expect(input).toHaveValue(typed);

    const page = await api.list();
    list.mockResolvedValueOnce({ ...page, items: page.items.map((item) => nameOf(item) === name
      ? { ...item, customerName: '서버 새 이름', customerVersion: 2 } : item) });
    await focus();
    expect(await screen.findByRole('button', { name: /서버 새 이름/, expanded: true })).toBeInTheDocument();
    expect(screen.queryByText('최신 목록을 불러오지 못했어요.')).not.toBeInTheDocument();
    expect(input).toHaveValue(typed);
    if (editingCompletion) {
      await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.any(String),
        expect.objectContaining({ customerName: typed, customerVersion: 1 })));
    } else {
      await user.click(screen.getByRole('button', { name: '사후 문자 보내기' }));
      expect(fillIn).toHaveBeenCalledWith(expect.any(String),
        expect.objectContaining({ customerPhone: typed, customerVersion: 1 }), expect.any(String));
    }
  });

  it('10초마다, 그리고 화면으로 돌아오면 목록을 다시 읽는다', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockActions();
      const list = vi.spyOn(api, 'list');
      render(<CompletionHomePreview api={api} />);
      await screen.findByRole('button', { name: /고객A/ });
      const before = list.mock.calls.length;
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(list.mock.calls.length).toBe(before + 1);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(list.mock.calls.length).toBe(before + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('앞 갱신이 늦으면 다음 주기·focus 갱신을 건너뛰고, 늦은 응답으로도 목록이 바뀐다', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockActions();
      const first = await api.list();
      const slower = { ...first, items: first.items.filter((item) => nameOf(item) !== '고객B') };
      const list = vi.spyOn(api, 'list')
        .mockResolvedValueOnce(first)
        .mockImplementation(() => new Promise((done) => setTimeout(() => done(slower), 15_000)));
      render(<CompletionHomePreview api={api} />);
      await screen.findByRole('button', { name: /고객B/ });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(list).toHaveBeenCalledTimes(2);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(4_000);
      });
      expect(list).toHaveBeenCalledTimes(2);
      // 응답 전(20초)의 주기 갱신도 건너뛰고, 요청 15초 뒤 늦은 응답이 목록을 바꾼다.
      await act(async () => { vi.advanceTimersByTime(11_500); });
      await waitFor(() => expect(screen.queryByRole('button', { name: /고객B/ })).not.toBeInTheDocument());
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('열어 둔 카드가 다른 곳에서 처리돼 목록에서 빠지면 상세 자리에 안내한다', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = createMockActions();
      const first = await api.list();
      render(<CompletionHomePreview api={api} />);
      await open('고객A');
      vi.spyOn(api, 'list').mockResolvedValue({ ...first, items: first.items.filter((item) => nameOf(item) !== '고객A') });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(await screen.findByText('다른 곳에서 처리된 카드예요.')).toBeInTheDocument();
      expect(screen.queryByRole('complementary', { name: /카드 상세/ })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /고객C/ }));
      expect(screen.queryByText('다른 곳에서 처리된 카드예요.')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('완료 카드 [치우기](D-133): 바로 빠지고 3초 안에 [실행 취소]하면 아무것도 보내지 않는다. 3초가 지나면 본 버전으로 보낸다', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const api = createMockActions();
    const dismiss = vi.spyOn(api, 'dismiss');
    render(<CompletionHomePreview api={api} />);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // 목록 행(이름으로 시작)만 — [실행 취소]의 이름 "고객A님 …"은 빼고 찾는다.
    const row = () => screen.queryByRole('button', { name: /^고객A(?!님)/ });
    const panel = () => screen.getByRole('complementary', { name: /카드 상세/ });
    await open('고객A', user);
    await user.click(within(panel()).getByRole('button', { name: '치우기' }));
    expect(row()).not.toBeInTheDocument();
    expect(screen.getByText('고객A님 완료 카드를 치웠어요.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /실행 취소/ }));
    expect(row()).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3_200); });
    expect(dismiss).not.toHaveBeenCalled();
    await open('^고객A(?!님)', user);
    await user.click(within(panel()).getByRole('button', { name: '치우기' }));
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(dismiss).toHaveBeenCalledWith(expect.any(String), 1, expect.any(String));
    expect((await api.list()).items.some((item) => nameOf(item) === '고객A')).toBe(false);
    // 3초 뒤에도 안내 줄 자리는 남고 [실행 취소]만 빠진다(12/21 사용자 QA).
    expect(screen.getByText('고객A님 완료 카드를 치웠어요.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /실행 취소/ })).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

