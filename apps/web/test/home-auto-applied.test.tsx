import type { AutoAppliedItem } from '@bv/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createAutoAppliedApi } from '@/features/cards/autoAppliedApi';
import { createHttp } from '@/lib/http';
import { AutoAppliedPage } from '@/pages/home/AutoApplied';

const confirmed: AutoAppliedItem = {
  appointmentId: 'auto-confirmed', appointmentVersion: 1, undoId: 'auto-confirmed', kind: 'naver_confirmed',
  customerName: '합성 손님 A', customerLinked: false, startAt: '2099-12-20T01:00:00Z', appliedAt: '2099-12-19T00:00:00Z',
  previousStartAt: null, menuName: '관리', revertibleUntil: '2099-12-20T00:00:00Z', customerLinkCardId: 'link-card',
};
const cancelled: AutoAppliedItem = {
  ...confirmed, appointmentId: 'auto-cancelled', customerName: '합성 손님 B', kind: 'naver_cancelled',
  undoId: null, revertibleUntil: null, customerLinkCardId: null,
};
const expired: AutoAppliedItem = {
  ...confirmed, appointmentId: 'auto-expired', undoId: 'auto-expired', customerName: '합성 손님 C',
  customerLinkCardId: null, startAt: '2020-12-20T01:00:00Z', appliedAt: '2020-12-19T00:00:00Z', revertibleUntil: '2020-12-20T00:00:00Z',
};

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data, error: null }), {
  headers: { 'Content-Type': 'application/vnd.beautifulvoice.envelope+json' },
});

describe('최근 자동 반영', () => {
  it('확정·취소·만료를 구분하고, 불명확한 결과는 같은 키로 재확인한다', async () => {
    let postCalls = 0;
    const fakeFetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'GET') return ok({ autoApplied: [
        postCalls > 1 ? { ...confirmed, revertibleUntil: null } : confirmed, cancelled, expired,
      ], nextCursor: null });
      postCalls += 1;
      if (postCalls === 1) throw new TypeError('connection lost');
      return ok({ undoId: confirmed.undoId, outcome: 'undone', naverStillBooked: true });
    });
    const api = createAutoAppliedApi(createHttp(fakeFetch));
    const user = userEvent.setup();
    render(<MemoryRouter><AutoAppliedPage api={api} /></MemoryRouter>);

    expect(await screen.findByText('취소 반영')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '누구인지 정하기' })).toHaveAttribute('href', '/home?card=link-card');
    expect(screen.queryByRole('button', { name: '합성 손님 B 예약 되돌리기' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '합성 손님 C 예약 되돌리기' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '합성 손님 A 예약 되돌리기' }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: '되돌리기' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('결과를 확인하지 못했어요');
    await user.click(within(dialog).getByRole('button', { name: '되돌리기' }));
    expect(await screen.findByText('캘린더에서만 지웠어요. 네이버 예약은 네이버에서 직접 취소해 주세요.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: '합성 손님 A 예약 되돌리기' })).not.toBeInTheDocument());

    const posts = fakeFetch.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.[0]).toBe('/api/undo/auto-confirmed');
    expect(posts[0]?.[1].body).toBeUndefined();
    expect(new Headers(posts[0]?.[1].headers).get('Idempotency-Key')).toBeTruthy();
    expect(posts[0]).toEqual(posts[1]);
  });
});
