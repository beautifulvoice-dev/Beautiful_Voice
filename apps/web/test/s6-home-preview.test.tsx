import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import { HttpError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';

const button = () => screen.getByRole('button', { name: '전부 허가' });
async function open(name: string, user = userEvent.setup()) {
  await user.click(await screen.findByRole('button', { name: new RegExp(name) }));
  await screen.findByRole('complementary', { name: '완료 카드 상세' });
  return user;
}

it('목록은 받은 순서로 보이고 행을 열면 상세에서 미리 보기를 보여 준다', async () => {
  const api = createMockActions();
  render(<CompletionHomePreview api={api} />);
  const queue = screen.getByRole('region', { name: /내가 허가할 일/ });
  await screen.findByRole('button', { name: /고객A/ });
  const rows = within(queue).getAllByRole('button');
  expect(rows.map((row) => row.textContent?.match(/고객[A-F]/)?.[0])).toEqual(['고객A', '고객B', '고객C', '고객D', '고객E', '고객F']);
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  await open('고객A');
  // 선택한 카드: 연보라 바탕 + 1px 브랜드 테두리 역할 토큰(통합 디자인 명세 #d4c9f7)
  expect(screen.getByRole('button', { name: /고객A/, expanded: true })).toHaveClass('bg-brand-weak', 'ring-brand-line');
  expect(await screen.findByText(/고객A님, 오늘/)).toBeInTheDocument();
  expect(screen.getByLabelText('고객 이름')).toHaveValue('고객A');
  expect(screen.getByText('메뉴 불일치')).toBeInTheDocument();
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

it('확인한 차감안으로 한 장만 허가하고 그 카드를 목록에서 뺀다', async () => {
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

it('409 뒤 새 차감안을 보여 주고 두 번째 허가를 새 키로 보낸다', async () => {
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

it('선택이 필요한 카드는 차감 방법을 정한 뒤에만 허가할 수 있다', async () => {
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

it('평소엔 [변경]만 보이고, 금액을 비우면 허가할 수 없으며 0을 적으면 차감 안 함으로 바뀐다', async () => {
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

it('고른 횟수권의 잔여보다 많이 적어도 허가할 수 있고 잔액 부족을 횟수로 경고한다', async () => {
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

it('1,000만 원을 넘는 금액은 한 번 확인한 뒤에만 허가한다', async () => {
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
  await user.click(screen.getByRole('button', { name: '그대로 허가' }));
  expect(await screen.findByRole('status')).toHaveTextContent('예약을 완료');
  expect(resolve.mock.calls[0]?.[1].walletOverride).toEqual({ instrument: 'prepaid', amount: 10_000_001 });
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
