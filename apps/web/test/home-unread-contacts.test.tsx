// 홈-A "읽지 못한 연락"(정본 D-120, 설계 20 끝 장): 띠 상태, 문자·통화 한 목록, 원문·녹음, [확인 완료] 하나.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { ContactsApi } from '@/features/contacts/api';
import { createMockContacts, seedUnreadContacts } from '@/features/contacts/mockApi';
import { HttpError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';
import { UnreadContactsBanner, UnreadContactsPage } from '@/pages/home/UnreadContacts';
import { setTestWidth } from './setup';

const NOW = Date.parse('2026-12-08T03:00:00Z');
const contactsApi = (pageSize?: number) => createMockContacts(seedUnreadContacts(NOW), pageSize);

function renderPage(api: ContactsApi) {
  setTestWidth(1280);
  render(<MemoryRouter><UnreadContactsPage api={api} /></MemoryRouter>);
}
const rows = () => within(screen.getByRole('region', { name: /읽지 못한 연락/ })).getAllByRole('button', { expanded: false });
async function openRow(name: RegExp) {
  await userEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('complementary', { name: '연락 상세' });
}

describe('홈 띠', () => {
  const banner = (api: ContactsApi | null) => render(<MemoryRouter><UnreadContactsBanner api={api} /></MemoryRouter>);

  it('미연결이면 없고, 0건이면 없고, 있으면 "읽지 못한 연락 N건 · 보기"로 연락 화면에 간다', async () => {
    const { unmount } = banner(null);
    expect(screen.queryByText(/읽지 못한 연락/)).not.toBeInTheDocument();
    unmount();
    const empty = banner(createMockContacts([]));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.queryByText(/읽지 못한 연락/)).not.toBeInTheDocument();
    empty.unmount();
    banner(contactsApi());
    expect(await screen.findByRole('link', { name: '읽지 못한 연락 4건 · 보기' })).toHaveAttribute('href', '/home/contacts');
  });

  it('한 쪽보다 많아도 불러온 건수가 아니라 서버가 준 전체 건수를 보인다(S09-6)', async () => {
    banner(contactsApi(3));
    expect(await screen.findByRole('link', { name: '읽지 못한 연락 4건 · 보기' })).toBeInTheDocument();
  });

  it('처음부터 실패하면 오류와 [다시 시도], 다시 시도하면 건수가 보인다', async () => {
    const api = contactsApi();
    const real = api.listUnread.bind(api);
    vi.spyOn(api, 'listUnread').mockRejectedValueOnce(new Error('network')).mockImplementation(real);
    banner(api);
    expect(await screen.findByText(/읽지 못한 연락을 불러오지 못했어요/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('link', { name: /4건/ })).toBeInTheDocument();
  });

  it('새로 읽기가 실패하면 마지막 건수를 그대로 두고 알린다', async () => {
    const api = contactsApi();
    banner(api);
    await screen.findByRole('link', { name: /4건/ });
    vi.spyOn(api, 'listUnread').mockRejectedValue(new Error('network'));
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByText(/최신 건수를 불러오지 못했어요/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /4건/ })).toBeInTheDocument();
  });

  it('홈에서 띠가 카드 목록 위에 함께 보인다', async () => {
    render(<MemoryRouter><CompletionHomePreview api={createMockActions()} cards={null} contacts={contactsApi()} /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: /읽지 못한 연락 4건/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /고객A/ })).toBeInTheDocument();
  });
});

describe('/home/contacts', () => {
  it('문자·통화를 최근 순 한 목록에: 고객 이름, 아니면 번호, 숨긴 번호는 "번호 비공개"', async () => {
    renderPage(contactsApi());
    await screen.findByRole('button', { name: /고객D/ });
    expect(rows().map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^통화고객D.*녹음이 오지 않았어요$/),
      expect.stringMatching(/^통화010-0000-0735.*읽지 못했어요 · 녹음 있음$/),
      expect.stringMatching(/^문자번호 비공개.*읽지 못했어요$/),
      expect.stringMatching(/^문자010-0000-0800.*읽지 못했어요$/),
    ]);
  });

  it('문자는 원문을, 녹음 있는 통화만 다시 듣기를 보인다. 명단 손님은 이름과 번호를 함께', async () => {
    renderPage(contactsApi());
    let detail = await openRow(/010-0000-0800/);
    expect(await within(detail).findByLabelText('원문')).toHaveTextContent('다음 주 화요일 3시 예약 부탁드려요');
    expect(within(detail).queryByLabelText('녹음 다시 듣기')).not.toBeInTheDocument();
    detail = await openRow(/010-0000-0735/);
    expect(within(detail).getByLabelText('녹음 다시 듣기')).toHaveAttribute('src', expect.stringMatching(/\/recording$/));
    detail = await openRow(/고객D/);
    expect(detail).toHaveTextContent('고객D · 010-0000-0720');
    expect(within(detail).queryByLabelText('녹음 다시 듣기')).not.toBeInTheDocument();
  });

  it('버튼은 [확인 완료] 하나 — 누르면 확인 창 없이 키·버전을 보내고 목록에서 내린다', async () => {
    const api = contactsApi();
    const acknowledge = vi.spyOn(api, 'acknowledge');
    renderPage(api);
    const detail = await openRow(/010-0000-0735/);
    expect(within(detail).getAllByRole('button').map((b) => b.textContent)).toEqual(['확인 완료']);
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(acknowledge).toHaveBeenCalledWith(expect.stringMatching(/735$/), 1, expect.any(String));
    expect(await screen.findByText('확인 완료로 내렸어요.')).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByRole('button', { name: /010-0000-0735/ })).not.toBeInTheDocument();
  });

  it('결과를 모르면(네트워크) 같은 키로 다시 누를 수 있고, 그사이 바뀌었으면(409) 알리고 다시 읽는다', async () => {
    const api = contactsApi();
    const acknowledge = vi.spyOn(api, 'acknowledge').mockRejectedValueOnce(new Error('network')).mockRejectedValueOnce(new HttpError(409, 'VERSION_CONFLICT'));
    renderPage(api);
    const detail = await openRow(/010-0000-0735/);
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('결과를 확인하지 못했어요. 다시 눌러 주세요.');
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(acknowledge.mock.calls[1]![2]).toBe(acknowledge.mock.calls[0]![2]);
    expect(await screen.findByRole('alert')).toHaveTextContent('그사이 바뀌었어요. 목록을 다시 불러왔어요.');
    expect(screen.queryByRole('complementary', { name: '연락 상세' })).not.toBeInTheDocument();
  });

  it('없어졌으면(404) "그사이 바뀌었어요"로 알리고 다시 읽는다', async () => {
    const api = contactsApi();
    vi.spyOn(api, 'acknowledge').mockRejectedValueOnce(new HttpError(404, 'NOT_FOUND'));
    renderPage(api);
    const detail = await openRow(/010-0000-0735/);
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('그사이 바뀌었어요. 목록을 다시 불러왔어요.');
    expect(screen.queryByRole('complementary', { name: '연락 상세' })).not.toBeInTheDocument();
  });

  it('로그인이 끝났으면(401) 다시 로그인하게, 그 밖의 거절(403)은 공통 오류 문구 — 둘 다 상세를 열어 두고 다음엔 새 키로 보낸다', async () => {
    const api = contactsApi();
    const acknowledge = vi.spyOn(api, 'acknowledge')
      .mockRejectedValueOnce(new HttpError(401, 'UNAUTHENTICATED'))
      .mockRejectedValueOnce(new HttpError(403, 'FORBIDDEN'));
    renderPage(api);
    const detail = await openRow(/010-0000-0735/);
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('로그인이 끝났어요. 다시 로그인해 주세요.');
    expect(screen.getByRole('link', { name: '다시 로그인' })).toHaveAttribute('href', '/login');
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('저장하지 못했어요. 잠시 뒤 다시 시도해 주세요.'));
    expect(screen.getByRole('complementary', { name: '연락 상세' })).toBeInTheDocument();
    expect(acknowledge.mock.calls[1]![2]).not.toBe(acknowledge.mock.calls[0]![2]);
  });

  it('휴대폰 폭에서 상세를 연 채 실패해도 안내가 보인다(코덱스 #189)', async () => {
    const api = contactsApi();
    vi.spyOn(api, 'acknowledge').mockRejectedValueOnce(new Error('network'));
    setTestWidth(375);
    render(<MemoryRouter><UnreadContactsPage api={api} /></MemoryRouter>);
    const detail = await openRow(/010-0000-0735/);
    expect(screen.queryByRole('heading', { name: /읽지 못한 연락/ })).not.toBeInTheDocument(); // 상세를 열면 목록이 숨는다
    await userEvent.click(within(detail).getByRole('button', { name: '확인 완료' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('결과를 확인하지 못했어요. 다시 눌러 주세요.');
  });

  it('[더 보기]로 다음 쪽을 이어 붙인다', async () => {
    renderPage(contactsApi(3));
    await screen.findByRole('button', { name: /고객D/ });
    expect(rows()).toHaveLength(3);
    expect(screen.getByRole('heading', { name: /읽지 못한 연락/ })).toHaveTextContent('읽지 못한 연락 4'); // 제목은 전체 건수
    expect(screen.queryByRole('button', { name: /010-0000-0800/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '더 보기' }));
    expect(await screen.findByRole('button', { name: /010-0000-0800/ })).toBeInTheDocument();
    expect(rows()).toHaveLength(4);
    expect(screen.queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
  });

  it('연결 전(실제 모드)에는 준비 중 안내', () => {
    render(<MemoryRouter><UnreadContactsPage api={null} /></MemoryRouter>);
    expect(screen.getByText('아직 준비 중인 화면이에요')).toBeInTheDocument();
  });
});
