import type { CustomerLinkCard, LinkCustomerRequest } from '@bv/contracts';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import { HttpError, NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { linkCustomer } from '@/pages/home/CustomerLinkInspector';

const card: CustomerLinkCard = {
  id: 'link-1', kind: 'customer_link', status: 'pending', cardVersion: 3,
  receivedAt: '2026-12-19T02:10:00Z', startAt: '2026-12-20T03:00:00Z',
  expiresAt: '2026-12-21T03:00:00Z', summary: '네이버 예약 고객 확인', appointmentId: 'booking',
  guestName: '합성 손님', candidates: [{ id: 'known', name: '합성 손님', phoneTail: '3210' }],
};

const success = (request: LinkCustomerRequest) => ({
  outcome: request.choice.kind === 'later' ? 'later' as const : 'linked' as const,
  customerId: request.choice.kind === 'later' ? null : 'known',
  appointmentId: card.appointmentId,
  appointmentVersion: 2,
});

function setup(item: CustomerLinkCard, sendCustomerLink: typeof linkCustomer, direct = false) {
  const api = { ...createMockActions(), list: vi.fn(async () => ({ items: [item], nextCursor: null })) };
  render(<MemoryRouter initialEntries={[direct ? '/home?card=link-1' : '/home']}>
    <CompletionHomePreview api={api} cards={null} contacts={null} recent={null} sendCustomerLink={sendCustomerLink} />
  </MemoryRouter>);
  return { api, user: userEvent.setup() };
}

describe('홈 손님 확인 카드', () => {
  it('바로가기에서 카드를 열고, 후보 끝번호를 확인해 선택한 고객을 연결한다', async () => {
    const send = vi.fn<typeof linkCustomer>(async (_id, request) => success(request));
    const { user } = setup(card, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    expect(send).not.toHaveBeenCalled();
    await user.click(within(panel).getByRole('radio', { name: /3210/ }));
    await user.click(within(panel).getByRole('button', { name: '선택한 고객 연결' }));
    expect(await screen.findByText('예약에 고객을 연결했어요.')).toBeInTheDocument();
    expect(send).toHaveBeenCalledWith(card.id, { cardVersion: 3, choice: { kind: 'existing', customerId: 'known' } }, expect.any(String));
    expect(screen.queryByRole('button', { name: /손님 확인.*합성 손님/ })).not.toBeInTheDocument();
  });

  it('후보가 없으면 등록이나 나중에를 제공하고, 번호 없는 등록은 같은 키로 재확인한다', async () => {
    const send = vi.fn<typeof linkCustomer>(async (_id, request) => success(request)).mockRejectedValueOnce(new NetworkError());
    const { user } = setup({ ...card, candidates: [] }, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    expect(within(panel).queryByRole('radio')).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '나중에' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '새 고객으로 등록' }));
    expect(within(panel).getByRole('textbox', { name: '이름' })).toHaveValue(card.guestName);
    await user.click(within(panel).getByRole('button', { name: '등록하고 연결' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('저장 결과를 확인하지 못했어요');
    await user.click(within(panel).getByRole('button', { name: '다시 확인' }));
    expect(await screen.findByText('예약에 고객을 연결했어요.')).toBeInTheDocument();
    expect(send.mock.calls[0]).toEqual([card.id, { cardVersion: 3, choice: { kind: 'create', name: card.guestName, phone: null } }, expect.any(String)]);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it('목록 갱신에서 카드가 빠진 뒤에도 처음 요청과 같은 키와 본문으로 재확인한다', async () => {
    const send = vi.fn<typeof linkCustomer>(async (_id, request) => success(request)).mockRejectedValueOnce(new NetworkError());
    const { api, user } = setup(card, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    await user.click(within(panel).getByRole('button', { name: '나중에' }));
    expect(await within(panel).findByRole('alert')).toBeInTheDocument();
    api.list.mockResolvedValue({ items: [], nextCursor: null });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.queryByRole('complementary', { name: '손님 확인 카드 상세' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '다시 확인' }));
    expect(await screen.findByText(/고객 연결을 나중으로 미뤘어요/)).toBeInTheDocument();
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it('나중에를 누르면 상세만 닫히고, 목록에 남은 카드로 이어서 고객을 연결한다', async () => {
    const send = vi.fn<typeof linkCustomer>(async (_id, request) => success(request));
    const { user } = setup(card, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    await user.click(within(panel).getByRole('button', { name: '나중에' }));
    expect(await screen.findByText(/손님 확인 카드는 목록에 남아 있어요/)).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: '손님 확인 카드 상세' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /손님 확인.*합성 손님/ }));
    await user.click(screen.getByRole('radio', { name: /3210/ }));
    await user.click(screen.getByRole('button', { name: '선택한 고객 연결' }));
    expect(await screen.findByText('예약에 고객을 연결했어요.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /손님 확인.*합성 손님/ })).not.toBeInTheDocument();
  });

  it('신규 등록을 취소하면 후보 선택으로 돌아간다', async () => {
    const send = vi.fn<typeof linkCustomer>();
    const { user } = setup(card, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    await user.click(within(panel).getByRole('button', { name: '새 고객으로 등록' }));
    await user.click(within(panel).getByRole('button', { name: '취소' }));
    expect(within(panel).getByRole('radio', { name: /3210/ })).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('다른 곳에서 연결을 마친 예약은 카드를 닫고 목록을 다시 읽는다', async () => {
    const send = vi.fn<typeof linkCustomer>().mockRejectedValue(new HttpError(409, 'INVALID_TRANSITION', { reason: 'TARGET_CHANGED' }));
    const { api, user } = setup(card, send, true);
    const panel = await screen.findByRole('complementary', { name: '손님 확인 카드 상세' });
    await user.click(within(panel).getByRole('button', { name: '나중에' }));
    expect(await screen.findByText(/그사이 예약이 바뀌었거나/)).toBeInTheDocument();
    expect(send).toHaveBeenCalledWith(card.id, { cardVersion: 3, choice: { kind: 'later' } }, expect.any(String));
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});
