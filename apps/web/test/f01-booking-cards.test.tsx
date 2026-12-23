// F01 홈 예약 카드(설계 20 §7): 빈 칸마다 [비우기]/[수정] 확인(M5-R17, D-153), 시간 확인, 결과를 모를 때 최초 요청 재생, 수락 전 아무것도 안 만듦.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createMockActions } from '@/features/actions/mockApi';
import type { BookingCard } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { createMemoryCalendarApi, type CalendarApi } from '@/features/calendar/api';
import { seedDesignScene } from '@/features/calendar/mockData';
import { HttpError, NetworkError } from '@/lib/http';
import { CompletionHomePreview } from '@/pages/home/CompletionHomePreview';

const TODAY = '2026-12-07';

function setup(seed = seedHomeCards(TODAY), preview?: CalendarApi['previewWarnings']) {
  // 캘린더 예시 예약을 카드 주(12/07~) 앞 주에 고정한다. 기본값은 오늘 기준이라 날짜가 바뀌면 겹침 경고가 생긴다.
  const calendar = createMemoryCalendarApi(seedDesignScene('2026-11-30'));
  const create = vi.spyOn(calendar, 'createAppointment');
  // 가짜 카드 미리 보기는 고친 시각의 경고를 캘린더에 묻는다.
  if (preview) vi.spyOn(calendar, 'previewWarnings').mockImplementation(preview);
  const cards = createMockCards(() => calendar, seed);
  const real = cards.accept.bind(cards);
  const accept = vi.spyOn(cards, 'accept');
  render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} /></MemoryRouter>);
  return { calendar, create, cards, accept, real, user: userEvent.setup() };
}

async function openCard(name: RegExp, user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name }));
  return screen.findByRole('complementary', { name: '예약 카드 상세' });
}

const acceptButton = () => screen.getByRole('button', { name: '수락' });
/** 막힌 [수락]은 눌러서 남은 칸으로 갈 수 있게 disabled 대신 aria-disabled다. */
const expectBlocked = () => expect(acceptButton()).toHaveAttribute('aria-disabled', 'true');
const expectReady = () => { expect(acceptButton()).toBeEnabled(); expect(acceptButton()).not.toHaveAttribute('aria-disabled'); };
/** 빈 칸 하나의 확인 묶음([비우기]·[수정]). */
const blankOf = (panel: HTMLElement, title: string) => within(within(panel).getByRole('group', { name: title }));
const timeRadios = (panel: HTMLElement) => within(within(panel).getByRole('radiogroup', { name: '날짜·시각 고르기' })).getAllByRole('radio');

it('예약·문의 카드가 완료 카드와 한 목록에 보이고, 수락 창구가 없으면(실제 모드 전) 보이지 않는다', async () => {
  const cards = createMockCards(() => null, seedHomeCards(TODAY));
  const { unmount } = render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={cards} /></MemoryRouter>);
  const queue = screen.getByRole('region', { name: /내가 허가할 일/ });
  expect(await within(queue).findByRole('button', { name: /예약.*고객K/ })).toBeInTheDocument();
  expect(within(queue).getByRole('button', { name: /문의.*고객N/ })).toBeInTheDocument();
  unmount();
  render(<MemoryRouter><CompletionHomePreview api={createMockActions(() => cards.pending())} cards={null} /></MemoryRouter>);
  await screen.findByRole('region', { name: /내가 허가할 일/ });
  await waitFor(() => expect(screen.queryByRole('button', { name: /고객K/ })).not.toBeInTheDocument());
});

it('빈 칸이 없는 카드는 바로 수락되고, 그 전에는 캘린더에 아무것도 만들지 않으며, 수락하면 캘린더에서 볼 수 있다', async () => {
  const { create, accept, user } = setup();
  const panel = await openCard(/고객K/, user);
  expect(within(panel).queryByRole('radio', { name: '비우기' })).not.toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
  await user.click(acceptButton());
  expect(accept).toHaveBeenCalledWith(expect.any(String), { cardVersion: 1, changes: {} }, expect.any(String));
  expect(create).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '캘린더에서 보기' })).toHaveAttribute('href', '/calendar?date=2026-12-08');
  await waitFor(() => expect(screen.queryByRole('button', { name: /고객K/ })).not.toBeInTheDocument());
});

it('다녀간 예약은 목록과 상세에 표시하고 문자 발송 안내를 바꾼다', async () => {
  const booking = seedHomeCards(TODAY)[0] as BookingCard;
  const { user } = setup([{ ...booking, pastVisit: true }]);
  const panel = await openCard(/고객K.*다녀간 예약/, user);
  expect(within(panel).getByText('다녀간 예약')).toBeInTheDocument();
  expect(within(panel).getByText('수락하면 지난 예약으로 기록하고 확정 문자는 보내지 않아요.')).toBeInTheDocument();
  expect(within(panel).queryByText('수락하면 확정 문자를 보내요.')).not.toBeInTheDocument();
});

it.each([
  ['명단 이름 그대로 · 고객K', { choice: 'keep' }, '고객K'],
  ['연락처 이름으로 고치기 · 고객별칭', { choice: 'rename', name: '고객누리' }, '고객누리'],
] as const)('이름 확인 카드에서 %s 선택을 수락 요청에 담는다', async (choice, nameCheck, savedName) => {
  const card = seedHomeCards(TODAY)[0] as BookingCard;
  const nameMismatch = { rosterName: '고객K', contactName: '고객별칭' };
  const { accept, create, user } = setup([{ ...card, nameMismatch }]);

  const panel = await openCard(/고객K.*이름 확인/, user);
  expectBlocked();
  expect(accept).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();

  await user.click(within(panel).getByRole('radio', { name: choice }));
  if (nameCheck.choice === 'rename') {
    const field = within(panel).getByRole('textbox', { name: '사용할 고객 이름' });
    expect(field).toHaveValue(nameMismatch.contactName);
    await user.clear(field);
    expectBlocked();
    await user.type(field, '고객누리');
  }
  await user.click(acceptButton());

  expect(accept).toHaveBeenCalledWith(card.id, { cardVersion: 1, changes: {}, nameCheck }, expect.any(String));
  expect(await screen.findByText(`${savedName}님 예약을 넣었어요.`)).toBeInTheDocument();
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ customerName: savedName }));
});

it('이름 형식 오류를 받은 뒤 입력을 유지하고 올바른 이름으로 다시 수락한다', async () => {
  const card = seedHomeCards(TODAY)[0] as BookingCard;
  const { accept, user } = setup([{ ...card, nameMismatch: { rosterName: '고객K', contactName: '고객별칭' } }]);
  accept.mockRejectedValueOnce(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'nameCheck.name', code: 'NAME_REQUIRED' }] }));
  const panel = await openCard(/고객K.*이름 확인/, user);
  await user.click(within(panel).getByRole('radio', { name: /연락처 이름으로 고치기/ }));
  await user.click(acceptButton());
  expect(await within(panel).findByText('서버에서 이름을 확인하지 못했어요. 이름을 다시 적어 주세요.')).toBeInTheDocument();
  const field = within(panel).getByRole('textbox', { name: '사용할 고객 이름' });
  expect(field).toHaveValue('고객별칭');
  expectBlocked();
  await user.clear(field);
  await user.type(field, '고객누리');
  await user.click(acceptButton());
  expect(await screen.findByText('고객누리님 예약을 넣었어요.')).toBeInTheDocument();
});

it('서버에서 이름을 다시 확인하라고 하면 카드를 다시 읽고 이전 선택을 비운다', async () => {
  const card = seedHomeCards(TODAY)[0] as BookingCard;
  const { accept, user } = setup([{ ...card, nameMismatch: { rosterName: '고객K', contactName: '고객별칭' } }]);
  accept.mockRejectedValueOnce(new HttpError(422, 'NAME_UNCONFIRMED'));
  const panel = await openCard(/고객K.*이름 확인/, user);
  await user.click(within(panel).getByRole('radio', { name: '명단 이름 그대로 · 고객K' }));
  await user.click(acceptButton());

  expect(await screen.findByText('명단 이름과 폰 연락처 이름이 달라요. 사용할 이름을 골라 주세요.')).toBeInTheDocument();
  await waitFor(() => expectBlocked());
  expect(screen.getByRole('radio', { name: '명단 이름 그대로 · 고객K' })).not.toBeChecked();
});

it('번호가 없는 카드는 안내를 보이고, [수정]으로 번호를 채워 수락한다. 값 있는 칸은 [고치기]를 눌러야 바뀐다', async () => {
  const { accept, user } = setup();
  // 목록 요약 줄에 날짜·시각을 함께 보인다(12/21 사용자 QA).
  expect(await screen.findByRole('button', { name: /고객L.*네이버 · \d+\. \d+\..*2:00 · 수분 관리/ })).toBeInTheDocument();
  const panel = await openCard(/고객L/, user);
  expect(within(panel).getByText('번호가 없어 문자를 못 보내요.')).toBeInTheDocument();
  // [수락]이 꺼진 이유를 버튼 아래에 알린다(12/21 사용자 QA).
  expectBlocked();
  expect(acceptButton()).toHaveAccessibleDescription('수락하려면 남은 것: 전화번호 [비우기]나 [수정] 고르기');
  expect(within(panel).queryByRole('textbox', { name: '이름' })).not.toBeInTheDocument();
  await user.click(blankOf(panel, '전화번호가 비어 있어요').getByRole('radio', { name: '수정' }));
  // 번호 입력 칸이 비어 있는 동안은 문자 줄을 감추고, 번호를 치면 미리 보기 판정을 따른다.
  expect(within(panel).queryByText('번호가 없어 문자를 못 보내요.')).not.toBeInTheDocument();
  await user.type(within(panel).getByRole('textbox', { name: '전화번호' }), '010-0000-0203');
  expect(await within(panel).findByText('수락하면 확정 문자를 보내요.')).toBeInTheDocument();
  expect(within(panel).queryByText(/수락하려면 남은 것/)).not.toBeInTheDocument();
  await user.click(within(panel).getByRole('button', { name: '이름 고치기' }));
  const name = within(panel).getByRole('textbox', { name: '이름' });
  await user.clear(name);
  await user.type(name, '고객L2');
  await user.click(acceptButton());
  expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { customerName: '고객L2', customerPhone: '01000000203' } });
});

it('날짜·시각이 빈 카드, 이름·번호가 모두 빈 카드는 수락할 수 없다', async () => {
  const empty: BookingCard = { ...(seedHomeCards(TODAY)[0] as BookingCard), id: 'x1', customer: { id: null, name: '고객P', phone: null, hidden: false }, startAt: null };
  const nobody: BookingCard = { ...empty, id: 'x2', customer: { id: null, name: null, phone: null, hidden: false }, startAt: '2026-12-08T06:00:00.000Z', summary: '누군지 모름' };
  const { user } = setup([empty, nobody]);
  const panel = await openCard(/고객P/, user);
  expect(within(panel).getByText('채워야 수락돼요.')).toBeInTheDocument();
  expectBlocked();
  await openCard(/이름·번호 없음/, user);
  expectBlocked();
});

describe('빈 칸 확인(M5-R17, D-153)', () => {
  it('막힌 [수락]을 누르면 저장하지 않고 맨 위 남은 칸으로 데려가며, 채우고 다시 누르면 다음 칸으로 간다', async () => {
    const blank: BookingCard = { ...(seedHomeCards(TODAY)[0] as BookingCard), id: 'x1', customer: { id: null, name: null, phone: '01000000911', hidden: false }, menu: null };
    const { accept, user } = setup([blank]);
    const panel = await openCard(/010-0000-0911/, user);
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument();

    await user.click(acceptButton());
    const name = blankOf(panel, '이름이 비어 있어요');
    expect(within(panel).getByRole('alert')).toHaveTextContent('먼저 해 주세요: 이름 [비우기]나 [수정] 고르기');
    expect(name.getByRole('radio', { name: '비우기' })).toHaveFocus();
    // 데려가기만 하고 대신 고르지 않는다.
    for (const radio of name.getAllByRole('radio')) expect(radio).not.toBeChecked();

    await user.click(name.getByRole('radio', { name: '수정' }));
    await user.click(acceptButton());
    expect(within(panel).getByRole('alert')).toHaveTextContent('먼저 해 주세요: 이름 적기');
    expect(within(panel).getByRole('textbox', { name: '이름' })).toHaveFocus();
    await user.keyboard('고객T');
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument();

    await user.click(acceptButton());
    expect(within(panel).getByRole('alert')).toHaveTextContent('메뉴 [비우기]나 [수정] 고르기');
    expect(accept).not.toHaveBeenCalled();
    await user.click(blankOf(panel, '메뉴가 비어 있어요').getByRole('radio', { name: '비우기' }));
    await waitFor(expectReady);
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { customerName: '고객T' }, clearedBlanks: ['menu'] });
  });

  it('메뉴가 빈 카드는 [비우기]나 [수정]을 고르기 전에는 수락할 수 없고, [비우기]를 고르면 그 칸을 clearedBlanks로 보낸다(AC-M5-8·9)', async () => {
    const { accept, user } = setup();
    const panel = await openCard(/고객M/, user);
    expectBlocked();
    await user.click(blankOf(panel, '메뉴가 비어 있어요').getByRole('radio', { name: '비우기' }));
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {}, clearedBlanks: ['menu'] });
    expect(await screen.findByText(/고객M님 예약을 넣었어요/)).toBeInTheDocument();
  });

  it('메뉴 [수정]은 매장 메뉴에서 고른 것을 보내고, 고르기 전에는 수락할 수 없다', async () => {
    const { accept, calendar, user } = setup();
    const [menu] = await calendar.menus();
    const panel = await openCard(/고객M/, user);
    await user.click(blankOf(panel, '메뉴가 비어 있어요').getByRole('radio', { name: '수정' }));
    expectBlocked();
    await user.click(await within(panel).findByRole('radio', { name: menu!.name }));
    await waitFor(() => expectReady()); // 바꾼 메뉴의 미리 보기를 받은 뒤에 켜진다
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { menuId: menu!.id } });
  });

  it('이름이 빈 카드는 [수정]으로 이름을 써서 수락한다(AC-M5-10). 쓰기 전에는 수락할 수 없다', async () => {
    const nameless: BookingCard = { ...(seedHomeCards(TODAY)[0] as BookingCard), id: 'x1', customer: { id: null, name: null, phone: '01000000911', hidden: false } };
    const { accept, user } = setup([nameless]);
    const panel = await openCard(/010-0000-0911/, user);
    expectBlocked();
    await user.click(blankOf(panel, '이름이 비어 있어요').getByRole('radio', { name: '수정' }));
    expectBlocked();
    await user.type(within(panel).getByRole('textbox', { name: '이름' }), '고객T');
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { customerName: '고객T' } });
    // 번호(010-0000-0911)가 아니라 넣은 이름으로 안내한다(QA 12/20).
    expect(await screen.findByText(/^고객T님 예약을 넣었어요\./)).toBeInTheDocument();
  });

  it('번호가 빈 카드에서 [비우기]를 고르면 예약만 넣고 문자는 보내지 않는다고 알린다(ST-M5-30)', async () => {
    const { accept, user } = setup();
    const panel = await openCard(/고객L/, user);
    await user.click(blankOf(panel, '전화번호가 비어 있어요').getByRole('radio', { name: '비우기' }));
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {}, clearedBlanks: ['customerPhone'] });
    expect(await screen.findByText(/고객L님 예약을 넣었어요/)).toBeInTheDocument();
    expect(screen.getByText('번호가 없어 문자를 못 보내요.')).toBeInTheDocument();
  });
});

it('시간 확인 카드는 날짜를 고르기 전에는 수락할 수 없고, 고른 시각을 늘 보낸다', async () => {
  const { accept, user } = setup();
  const panel = await openCard(/010-0000-0202/, user);
  expect(within(panel).getByText(/시간 확인/)).toBeInTheDocument();
  expectBlocked();
  const [rule] = timeRadios(panel);
  await user.click(rule!);
  for (const clear of within(panel).getAllByRole('radio', { name: '비우기' })) await user.click(clear);
  await waitFor(() => expectReady()); // 고른 시각의 경고(미리 보기)를 받은 뒤에 수락된다
  await user.click(acceptButton());
  expect(accept.mock.calls[0]![1].clearedBlanks).toEqual(['customerName', 'menu']);
  expect(accept.mock.calls[0]![1].changes.startAt).toBe('2026-12-09T02:00:00.000Z');
});

it('시간 확인 카드에 휴무일·영업시간 경고가 있어도 열리고, 시각을 고른 뒤에 그 날짜로 알린다(코덱스 #187)', async () => {
  const seed = seedHomeCards(TODAY).map((card) => card.id.endsWith('202') && card.kind === 'booking_registration'
    ? { ...card, warnings: [{ code: 'CLOSED_DAY', relatedIds: [] }, { code: 'OUTSIDE_BUSINESS_HOURS', relatedIds: [] }] } as BookingCard
    : card);
  const { user } = setup(seed, async () => [{ code: 'CLOSED_DAY', relatedIds: [] }, { code: 'OUTSIDE_BUSINESS_HOURS', relatedIds: [] }]);
  const panel = await openCard(/010-0000-0202/, user);
  expect(within(panel).queryByText(/휴무일이에요/)).not.toBeInTheDocument();
  const [rule] = timeRadios(panel);
  await user.click(rule!);
  expect(await within(panel).findByText('12/9(수)은 휴무일이에요.')).toBeInTheDocument();
  expect(within(panel).getByText(/영업시간.*밖이에요/)).toBeInTheDocument();
});

it('결과를 모르면 입력을 잠그고, 카드가 목록에서 빠져도 최초 본문·같은 키로 다시 확인해 첫 결과를 받는다', async () => {
  const { accept, real, create, user } = setup();
  // 서버는 저장했는데 응답을 잃은 경우.
  accept.mockImplementationOnce(async (...args) => { await real(...args); throw new NetworkError(); });
  await openCard(/고객K/, user);
  await user.click(acceptButton());
  expect(await screen.findByRole('button', { name: '다시 확인' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '수락' })).not.toBeInTheDocument();
  // 자동 갱신: 서버에서 카드가 빠졌다 — "처리됨"이라 하지 않고 홈 위에서 다시 확인하게 한다.
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(await screen.findByText(/처리됐거나 바뀌었을 수 있어요/)).toBeInTheDocument();
  expect(screen.getByText(/고객K님 수락 결과를 확인하지 못했어요/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '다시 확인' }));
  expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
  expect(accept).toHaveBeenCalledTimes(2);
  expect(accept.mock.calls[1]).toEqual(accept.mock.calls[0]);
  expect(create).toHaveBeenCalledTimes(1);
});

it('다른 고객이 쓰는 번호(409 PHONE_IN_USE)면 상세를 열어 둔 채 알리고, 넣은 번호가 남아 다시 고쳐 수락할 수 있다', async () => {
  const { accept, user } = setup();
  const panel = await openCard(/고객L/, user);
  await user.click(blankOf(panel, '전화번호가 비어 있어요').getByRole('radio', { name: '수정' }));
  const phone = within(panel).getByRole('textbox', { name: '전화번호' });
  await user.type(phone, '010-0000-0203');
  accept.mockRejectedValueOnce(new HttpError(409, 'PHONE_IN_USE'));
  await user.click(acceptButton());
  expect(await screen.findByText('다른 고객이 쓰는 번호예요. 고객 화면에서 확인해 주세요.')).toBeInTheDocument();
  expect(screen.getByRole('complementary', { name: '예약 카드 상세' })).toBe(panel);
  expect(phone).toHaveValue('010-0000-0203');
  await user.clear(phone);
  await user.type(phone, '010-0000-0204');
  await user.click(acceptButton());
  expect((await screen.findAllByText(/^고객L님 예약을 넣었어요\./)).length).toBeGreaterThan(0);
  expect(accept.mock.calls[1]![1].changes.customerPhone).toBe('01000000204');
});

it('버전이 바뀌면(409) 같은 카드를 최신 버전으로 다시 열고, 다시 수락은 새 키로 보낸다', async () => {
  const { accept, cards, user } = setup();
  await openCard(/고객K/, user);
  const card = cards.pending().find(({ id }) => id.endsWith('201')) as BookingCard;
  cards.upsert({ ...card, cardVersion: 2, summary: '시간을 바꿔 4시로 할게요' });
  await user.click(acceptButton());
  expect(await screen.findByText(/새 연락으로 카드가 바뀌었어요/)).toBeInTheDocument();
  expect(await screen.findByText('시간을 바꿔 4시로 할게요')).toBeInTheDocument();
  await user.click(acceptButton());
  expect(await screen.findByText('고객K님 예약을 넣었어요.')).toBeInTheDocument();
  expect(accept.mock.calls[1]![1].cardVersion).toBe(2);
  expect(accept.mock.calls[1]![2]).not.toBe(accept.mock.calls[0]![2]);
});

it('가짜 서버도 필수 칸·시간 확인을 다시 본다(웹 버튼만 믿지 않음)', async () => {
  const cards = createMockCards(() => null, seedHomeCards(TODAY));
  const timeCheck = cards.pending().find(({ id }) => id.endsWith('202'))!;
  await expect(cards.accept(timeCheck.id, { cardVersion: 1, changes: {} }, 'k1')).rejects.toEqual(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'REQUIRED' }] }));
  expect(cards.pending()).toContainEqual(timeCheck);
});

it('저장하면서 겹침이 나오면 넣은 뒤 경고 건수를 알린다(웹 수동 저장과 같게)', async () => {
  const { create, user } = setup();
  create.mockResolvedValueOnce({ ok: true, value: { id: 'a-x', warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a1'] }] } as never });
  await openCard(/고객K/, user);
  await user.click(acceptButton());
  expect(await screen.findByText('고객K님 예약을 넣었어요. 겹치는 일정·시간 경고 1건이 있어요.')).toBeInTheDocument();
});

describe('고친 시각의 경고(리뷰 #187)', () => {
  // 202 카드: 원래 시각(모델 날짜 12/8 11:00)에 겹침 경고. 규칙 날짜 12/9 11:00은 비어 있다.
  const overlapAtModel = () => seedHomeCards(TODAY).map((card) => card.id.endsWith('202') && card.kind === 'booking_registration'
    ? { ...card, warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a1'] }] } as BookingCard
    : card);
  const MODEL = '2026-12-08T02:00:00.000Z';

  it('시각을 고치면 미리 보기로 그 시각의 경고를 다시 받는다 — 빈 시각이면 겹침이 사라지고, 겹치는 시각이면 뜬다', async () => {
    const preview = vi.fn<CalendarApi['previewWarnings']>(async ({ startAt }) =>
      startAt === MODEL ? [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a1'] }] : []);
    const { user } = setup(overlapAtModel(), preview);
    const panel = await openCard(/010-0000-0202/, user);
    const [rule, model] = timeRadios(panel);
    await user.click(rule!);
    await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ startAt: '2026-12-09T02:00:00.000Z', staffId: null })));
    await waitFor(() => expect(within(panel).queryByText(/겹쳐요/)).not.toBeInTheDocument());
    await user.click(model!);
    expect(await within(panel).findByText('다른 예약 1건과 겹쳐요.')).toBeInTheDocument();
  });

  it('미리 보기를 기다리는 동안: 시각을 안 고쳤으면 카드 경고를 그대로 보이고, 고쳤으면 새 경고가 올 때까지 수락을 막는다(#248 리뷰)', async () => {
    const withOverlap = seedHomeCards(TODAY).map((card) => card.kind === 'booking_registration' && card.customer.name === '고객K'
      ? { ...card, warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a1'] }] } as BookingCard
      : card);
    const { cards, user } = setup(withOverlap);
    vi.spyOn(cards, 'preview').mockImplementation(() => new Promise(() => {}));
    const panel = await openCard(/고객K/, user);
    expect(within(panel).getByText('다른 예약 1건과 겹쳐요.')).toBeInTheDocument();
    expectReady();
    // 시각을 고른 카드(202): 새 경고가 오기 전에는 원래 경고를 숨기고 수락을 막는다.
    const other = await openCard(/010-0000-0202/, user);
    const [rule] = timeRadios(other);
    await user.click(rule!);
    for (const clear of within(other).getAllByRole('radio', { name: '비우기' })) await user.click(clear);
    expect(await within(other).findByText('고친 시각의 겹침을 확인하는 중이에요.')).toBeInTheDocument();
    expectBlocked();
  });

  it('미리 보기를 못 쓰면 경고가 카드에 처음 적힌 시각 기준이라고 밝힌다', async () => {
    const { cards, user } = setup(overlapAtModel());
    vi.spyOn(cards, 'preview').mockRejectedValue(new NetworkError());
    const panel = await openCard(/010-0000-0202/, user);
    const [rule] = timeRadios(panel);
    await user.click(rule!);
    expect(await within(panel).findByText(/겹쳐요.*카드에 처음 적힌 .*기준이에요/)).toBeInTheDocument();
    expectBlocked(); // 미리 보기가 없어도 카드 값으로 빈 칸(이름·메뉴)을 세어 확인받는다
  });
});

it('수락을 보내는 중에는 "결과를 확인하지 못했어요"를 보이지 않는다 — 결과를 모를 때만', async () => {
  const { accept, user } = setup();
  let finish!: () => void;
  accept.mockImplementationOnce(() => new Promise((_, reject) => { finish = () => reject(new NetworkError()); }));
  await openCard(/고객K/, user);
  await user.click(acceptButton());
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.queryByText(/결과를 확인하지 못했어요/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '다시 확인' })).not.toBeInTheDocument();
  await act(async () => { finish(); });
  expect(await screen.findByRole('button', { name: '다시 확인' })).toBeInTheDocument();
});

it('열어 둔 카드가 새 연락으로 바뀌어 상세를 새로 그리면 "카드가 바뀌었어요"를 알린다', async () => {
  const { cards, user } = setup();
  const panel = await openCard(/고객L/, user);
  await user.click(blankOf(panel, '전화번호가 비어 있어요').getByRole('radio', { name: '수정' }));
  await user.type(within(panel).getByRole('textbox', { name: '전화번호' }), '010-0000-0203');
  const card = cards.pending().find(({ id }) => id.endsWith('203')) as BookingCard;
  cards.upsert({ ...card, cardVersion: 2, summary: '오후 3시로 바꿀게요' });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(await screen.findByText('오후 3시로 바꿀게요')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(/새 연락으로 카드가 바뀌었어요.*입력하던 내용은 다시 채워 주세요/);
});

it('번호가 있는 카드는 수락하면 확정 문자를 보낸다고 한 줄로 보인다(ST-M5-5)', async () => {
  const { user } = setup();
  const panel = await openCard(/고객K/, user);
  expect(await within(panel).findByText('수락하면 확정 문자를 보내요.')).toBeInTheDocument();
});

it('예약 카드 [치우기]: 바로 목록에서 빠지고, 3초 안에 [실행 취소]하면 대기로 돌아와 아무것도 보내지 않는다. 3초가 지나면 보낸다(AC-S3-3)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { cards, create } = setup();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const dismiss = vi.spyOn(cards, 'dismiss');
    let panel = await openCard(/고객K/, user);
    await user.click(within(panel).getByRole('button', { name: '치우기' }));
    expect(screen.queryByRole('button', { name: /예약.*고객K/ })).not.toBeInTheDocument();
    expect(screen.getByText('고객K님 예약 카드를 치웠어요.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /실행 취소/ }));
    expect(screen.getByRole('button', { name: /예약.*고객K/ })).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3_200); });
    expect(dismiss).not.toHaveBeenCalled();
    panel = await openCard(/고객K/, user);
    await user.click(within(panel).getByText('치우기 이유 (선택)'));
    await user.selectOptions(within(panel).getByRole('combobox', { name: '치우는 이유' }), 'wrong_content');
    await user.click(within(panel).getByRole('button', { name: '치우기' }));
    expect(dismiss).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(dismiss).toHaveBeenCalledWith(expect.stringMatching(/201$/), 1, expect.any(String), 'wrong_content');
    expect(create).not.toHaveBeenCalled();
    expect(cards.pending().some(({ id }) => id.endsWith('201'))).toBe(false);
    // 3초가 지나도 안내 줄은 [실행 취소]만 빼고 남는다 — 줄이 빠져 목록이 올라오면 같은 자리를 누른 손가락에 다른 카드가 열린다(12/21 사용자 QA).
    expect(screen.getByText('고객K님 예약 카드를 치웠어요.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /실행 취소/ })).not.toBeInTheDocument();
    await openCard(/고객L/, user);
    expect(screen.queryByText('고객K님 예약 카드를 치웠어요.')).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it('결과를 모르는 수락이 남아 있으면 [치우기]를 숨긴다', async () => {
  const { accept, user } = setup();
  accept.mockRejectedValueOnce(new NetworkError());
  const panel = await openCard(/고객K/, user);
  await user.click(acceptButton());
  expect(await within(panel).findByRole('button', { name: '다시 확인' })).toBeInTheDocument();
  expect(within(panel).queryByRole('button', { name: '치우기' })).not.toBeInTheDocument();
});

describe('메뉴 확인(D-155)', () => {
  // 씨앗: 고객U = 추천으로 넣은 메뉴(m2 리프팅 관리, 적힌 이름 "리프팅"), 고객V = 못 맞춘 메뉴(적힌 이름 "두피 케어").
  const menuGroup = (panel: HTMLElement) => blankOf(panel, '메뉴 확인');

  it('추천 카드는 목록과 상세에 "메뉴 확인"과 적힌 시술명을 보이고, 메뉴를 누르기 전에는 수락할 수 없다. 추천을 그대로 눌러도 같은 menuId를 보낸다', async () => {
    const { accept, user } = setup();
    expect(await screen.findByRole('button', { name: /고객U.*메뉴 확인/ })).toBeInTheDocument();
    const panel = await openCard(/고객U/, user);
    expect(menuGroup(panel).getByText('연락에 적힌 시술명: 리프팅')).toBeInTheDocument();
    expectBlocked();
    expect(menuGroup(panel).getByText('메뉴를 골라야 수락돼요.')).toBeInTheDocument();
    await user.click(await menuGroup(panel).findByRole('radio', { name: '리프팅 관리 · 추천' }));
    expect(menuGroup(panel).queryByText('메뉴를 골라야 수락돼요.')).not.toBeInTheDocument();
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { menuId: 'm2' } });
    expect(await screen.findByText(/고객U님 예약을 넣었어요/)).toBeInTheDocument();
  });

  it('추천 카드에서 다른 메뉴를 누르면 그 menuId를 보낸다', async () => {
    const { accept, user } = setup();
    const panel = await openCard(/고객U/, user);
    await user.click(await menuGroup(panel).findByRole('radio', { name: '수분 관리' }));
    await waitFor(() => expectReady()); // 바꾼 메뉴의 미리 보기를 받은 뒤에 켜진다
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { menuId: 'm1' } });
  });

  it('못 맞춘 카드는 "메뉴가 비어 있어요" 대신 "메뉴 확인"과 적힌 이름을 보이고, [메뉴 고르기]로 고른 menuId를 보낸다', async () => {
    const { accept, user } = setup();
    expect(await screen.findByRole('button', { name: /고객V.*메뉴 확인.*두피 케어/ })).toBeInTheDocument();
    const panel = await openCard(/고객V/, user);
    expect(within(panel).queryByText('메뉴가 비어 있어요')).not.toBeInTheDocument();
    expect(menuGroup(panel).getByText('연락에 적힌 시술명: 두피 케어')).toBeInTheDocument();
    expectBlocked();
    await user.click(menuGroup(panel).getByRole('radio', { name: '메뉴 고르기' }));
    expectBlocked();
    await user.click(await menuGroup(panel).findByRole('radio', { name: '등 관리' }));
    await waitFor(() => expectReady()); // 바꾼 메뉴의 미리 보기를 받은 뒤에 켜진다
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { menuId: 'm3' } });
  });

  it('못 맞춘 카드는 표시가 빠졌거나 미리 보기 blanks에 menu가 없어도 확인을 받고, [비우기]면 clearedBlanks에 menu를 보낸다', async () => {
    const seed = seedHomeCards(TODAY).map((card) => card.id.endsWith('208') ? { ...card, menuCheck: false } as BookingCard : card);
    const { accept, cards, user } = setup(seed);
    const real = cards.preview.bind(cards);
    vi.spyOn(cards, 'preview').mockImplementation(async (id, request) => ({ ...(await real(id, request)), blanks: [] }));
    const panel = await openCard(/고객V/, user);
    expect(await within(panel).findByText('수락하면 확정 문자를 보내요.')).toBeInTheDocument(); // 미리 보기를 받은 뒤
    expectBlocked();
    await user.click(menuGroup(panel).getByRole('radio', { name: '비우기' }));
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {}, clearedBlanks: ['menu'] });
    expect(await screen.findByText(/고객V님 예약을 넣었어요/)).toBeInTheDocument();
  });

  it('표시 없는 카드도 [메뉴 고치기]로 바꿀 수 있고, 메뉴를 고르면 미리 보기를 다시 받아 경고를 다시 그린다', async () => {
    const { accept, cards, user } = setup();
    const real = cards.preview.bind(cards);
    const preview = vi.spyOn(cards, 'preview').mockImplementation(async (id, request) => ({ ...(await real(id, request)),
      warnings: request.changes.menuId === 'm2' ? [{ code: 'OVERLAP_APPOINTMENT', relatedIds: ['a1'] }] : [] }));
    const panel = await openCard(/고객K/, user);
    await user.click(within(panel).getByRole('button', { name: '메뉴 고치기' }));
    expect(await within(panel).findByRole('radio', { name: '수분 관리' })).toBeChecked(); // 카드의 메뉴가 골라져 있고, 그대로면 보내지 않는다
    await user.click(within(panel).getByRole('radio', { name: '리프팅 관리' }));
    expect(await within(panel).findByText('다른 예약 1건과 겹쳐요.')).toBeInTheDocument();
    expect(preview).toHaveBeenLastCalledWith(expect.any(String), { cardVersion: 1, changes: { menuId: 'm2' } });
    await user.click(within(panel).getByRole('radio', { name: '수분 관리' }));
    await waitFor(() => expect(within(panel).queryByText(/겹쳐요/)).not.toBeInTheDocument());
    await user.click(within(panel).getByRole('radio', { name: '등 관리' }));
    await waitFor(() => expectReady()); // 바꾼 메뉴의 미리 보기를 받은 뒤에 켜진다
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { menuId: 'm3' } });
  });

  it('메뉴만 바꿔도 새 미리 보기가 오기 전에는 카드 경고를 숨기고 수락을 막는다(#257 리뷰)', async () => {
    const { cards, user } = setup();
    const panel = await openCard(/고객K/, user);
    await waitFor(() => expectReady());
    vi.spyOn(cards, 'preview').mockImplementation(() => new Promise(() => {}));
    await user.click(within(panel).getByRole('button', { name: '메뉴 고치기' }));
    await user.click(await within(panel).findByRole('radio', { name: '리프팅 관리' }));
    expect(await within(panel).findByText('바꾼 메뉴의 겹침을 확인하는 중이에요.')).toBeInTheDocument();
    expectBlocked();
  });

  it('[메뉴 고치기]를 열어 다른 메뉴를 골랐다가 [닫기]하면 고른 것을 버리고 카드의 메뉴 그대로 수락한다', async () => {
    const { accept, user } = setup();
    const panel = await openCard(/고객K/, user);
    await user.click(within(panel).getByRole('button', { name: '메뉴 고치기' }));
    await user.click(await within(panel).findByRole('radio', { name: '리프팅 관리' }));
    await user.click(within(panel).getByRole('button', { name: '닫기' }));
    expect(within(panel).queryByRole('radio', { name: '리프팅 관리' })).not.toBeInTheDocument();
    expect(within(panel).getByText('수분 관리')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '메뉴 고치기' })).toBeInTheDocument();
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {} });
  });

  it('메뉴 확인과 시간 확인이 함께 붙은 카드는 둘 다 골라야 수락된다', async () => {
    const seed = seedHomeCards(TODAY).map((card) => card.id.endsWith('202')
      ? { ...card, customer: { ...card.customer, name: '고객W' }, menu: { id: 'm2', name: '리프팅 관리' }, menuCheck: true, menuText: '리프팅' } as BookingCard : card);
    const { accept, user } = setup(seed);
    expect(await screen.findByRole('button', { name: /고객W.*시간 확인.*메뉴 확인/ })).toBeInTheDocument();
    const panel = await openCard(/고객W/, user);
    await user.click(await menuGroup(panel).findByRole('radio', { name: '리프팅 관리 · 추천' }));
    expectBlocked();
    await user.click(timeRadios(panel)[0]!);
    // 시각을 고르면 새 경고(미리 보기)가 올 때까지 수락이 잠깐 꺼진다(#248).
    await waitFor(() => expectReady());
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: { startAt: '2026-12-09T02:00:00.000Z', menuId: 'm2' } });
  });

  it('메뉴 목록을 못 불러오면 [다시 시도]를 보이고 수락할 수 없다', async () => {
    const { cards, user } = setup();
    vi.spyOn(cards, 'menus').mockRejectedValue(new NetworkError());
    const panel = await openCard(/고객U/, user);
    expect(await within(panel).findByRole('button', { name: '다시 시도' })).toBeInTheDocument();
    expectBlocked();
  });

  it('가짜 서버도 추천 메뉴 카드를 메뉴 없이 받지 않는다', async () => {
    const cards = createMockCards(() => null, seedHomeCards(TODAY));
    const suggested = cards.pending().find(({ id }) => id.endsWith('207'))!;
    await expect(cards.accept(suggested.id, { cardVersion: 1, changes: {} }, 'k1')).rejects.toEqual(new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'menu', code: 'REQUIRED' }] }));
  });
});

describe('이름 확인(#105)', () => {
  const seedWithMismatch = () => seedHomeCards(TODAY).map((card) => card.customer.name === '고객K'
    ? { ...card, nameMismatch: { rosterName: '고객K', contactName: '합성연락처이름' } } as BookingCard : card);
  const nameGroup = (panel: HTMLElement) => within(within(panel).getByRole('radiogroup', { name: '이름 고르기' }));

  it('두 이름을 보이고, 고르기 전에는 수락할 수 없다. [연락처 이름으로 고치기]면 rename과 그 이름을 보낸다', async () => {
    const { accept, user } = setup(seedWithMismatch());
    const panel = await openCard(/고객K/, user);
    expectBlocked();
    expect(within(panel).getByText('이름을 골라야 수락돼요.')).toBeInTheDocument();
    await user.click(nameGroup(panel).getByRole('radio', { name: '연락처 이름으로 고치기 · 합성연락처이름' }));
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {}, nameCheck: { choice: 'rename', name: '합성연락처이름' } });
  });

  it('[명단 이름 그대로]면 keep을 보낸다. 이름 확인이 없는 카드에는 nameCheck를 보내지 않는다', async () => {
    const { accept, user } = setup(seedWithMismatch());
    const panel = await openCard(/고객K/, user);
    await user.click(nameGroup(panel).getByRole('radio', { name: '명단 이름 그대로 · 고객K' }));
    await user.click(acceptButton());
    expect(accept.mock.calls[0]![1]).toEqual({ cardVersion: 1, changes: {}, nameCheck: { choice: 'keep' } });
  });
});
