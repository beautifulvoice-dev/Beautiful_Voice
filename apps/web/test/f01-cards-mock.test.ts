// F01 가짜 카드 저장소(설계 20 §4): 서버가 할 검사 순서 — 키 재생, 버전, 필수 칸, 시간 확인 — 와 대체·완료·치우기.
import { describe, expect, it } from 'vitest';
import type { BookingCard, InquiryCard } from '@/features/cards/api';
import { createMockCards, seedHomeCards } from '@/features/cards/mockApi';
import { createMemoryCalendarApi } from '@/features/calendar/api';
import { createMockActions } from '@/features/actions/mockApi';
import { HttpError } from '@/lib/http';

const TODAY = '2026-12-07';
const cardId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const setup = () => {
  const calendar = createMemoryCalendarApi();
  return { calendar, cards: createMockCards(() => calendar, seedHomeCards(TODAY)) };
};
const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: HttpError) => `${error.status} ${error.code}`);

describe('수락', () => {
  it('수락하면 캘린더에 예약 하나를 만들고 카드는 대기에서 빠진다. 같은 키로 다시 오면 처음 결과만 돌려준다', async () => {
    const { calendar, cards } = setup();
    const first = await cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k1');
    expect(first).toMatchObject({ outcome: 'accepted', startAt: '2026-12-08T06:00:00.000Z' });
    expect(cards.pending().some(({ id }) => id === cardId(201))).toBe(false);
    expect(await cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k1')).toEqual(first);
    const { appointments } = await calendar.range('2026-12-08', '2026-12-08');
    expect(appointments.filter(({ customerName }) => customerName === '고객K')).toHaveLength(1);
  });

  it('같은 키의 수락이 동시에 와도 예약은 하나만 만든다(코덱스 #186)', async () => {
    const { calendar, cards } = setup();
    const [a, b] = await Promise.all([
      cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k1'),
      cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k1'),
    ]);
    expect(b).toEqual(a);
    const { appointments } = await calendar.range('2026-12-08', '2026-12-08');
    expect(appointments.filter(({ customerName }) => customerName === '고객K')).toHaveLength(1);
  });

  it('처음 보는 손님은 수락할 때마다 다른 고객 id를 받는다 — 카드가 빠진 뒤에도 겹치지 않는다', async () => {
    const { cards } = setup();
    const first = await cards.accept(cardId(202), { cardVersion: 1, changes: { startAt: '2026-12-09T02:00:00.000Z' }, clearedBlanks: ['customerName', 'menu'] }, 'k1');
    const booking = seedHomeCards(TODAY)[0] as BookingCard;
    cards.upsert({ ...booking, id: 'x1', customer: { id: null, name: '고객S', phone: '01000000901', hidden: false } });
    const second = await cards.accept('x1', { cardVersion: 1, changes: {} }, 'k2');
    if (first.kind !== 'booking_registration' || second.kind !== 'booking_registration') throw new Error('예약 등록 결과가 아니에요.');
    expect(second.customerId).not.toBe(first.customerId);
  });

  it('다른 키로 같은 카드 수락이 동시에 오면 두 번째는 409로 거절해 예약은 하나만 만든다. 첫 요청이 실패하면 다시 수락할 수 있다(주드 #186)', async () => {
    const { calendar, cards } = setup();
    const [a, b] = await Promise.allSettled([
      cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k1'),
      cards.accept(cardId(201), { cardVersion: 1, changes: {} }, 'k2'),
    ]);
    expect(a.status).toBe('fulfilled');
    expect(b).toEqual({ status: 'rejected', reason: new HttpError(409, 'INVALID_TRANSITION') });
    const { appointments } = await calendar.range('2026-12-08', '2026-12-08');
    expect(appointments.filter(({ customerName }) => customerName === '고객K')).toHaveLength(1);
    // 첫 수락이 실패(시간 확인 안 함)하면 카드가 풀려 다른 키로 고쳐 수락할 수 있다.
    const [first, second] = await Promise.allSettled([
      cards.accept(cardId(202), { cardVersion: 1, changes: {} }, 'k3'),
      cards.accept(cardId(202), { cardVersion: 1, changes: {} }, 'k4'),
    ]);
    expect(first).toEqual({ status: 'rejected', reason: new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'REQUIRED' }] }) });
    expect(second).toEqual({ status: 'rejected', reason: new HttpError(409, 'INVALID_TRANSITION') });
    expect(await code(cards.accept(cardId(202), { cardVersion: 1, changes: { startAt: '2026-12-09T02:00:00.000Z' }, clearedBlanks: ['customerName', 'menu'] }, 'k5'))).toBe('ok');
  });

  it('실패한 키는 보관하지 않아 고쳐서 같은 키로 다시 보낼 수 있다', async () => {
    const { cards } = setup();
    expect(await code(cards.accept(cardId(202), { cardVersion: 1, changes: {} }, 'k1'))).toBe('422 VALIDATION_FAILED');
    expect(await code(cards.accept(cardId(202), { cardVersion: 1, changes: { startAt: '2026-12-09T02:00:00.000Z' }, clearedBlanks: ['customerName', 'menu'] }, 'k1'))).toBe('ok');
  });

  it('버전이 다르면 409, 필수 칸이 비면 422, 시간 확인 카드는 고른 시각이 없으면 422', async () => {
    const { cards } = setup();
    expect(await code(cards.accept(cardId(201), { cardVersion: 2, changes: {} }, 'k1'))).toBe('409 VERSION_CONFLICT');
    expect(await code(cards.accept(cardId(202), { cardVersion: 1, changes: {} }, 'k2'))).toBe('422 VALIDATION_FAILED');
    expect(await code(cards.accept(cardId(202), { cardVersion: 1, changes: { startAt: '2026-12-09T02:00:00.000Z' }, clearedBlanks: ['customerName', 'menu'] }, 'k3'))).toBe('ok');
    const empty: BookingCard = { ...(seedHomeCards(TODAY)[0] as BookingCard), id: 'x1', customer: { id: null, name: null, phone: null, hidden: false } };
    cards.upsert(empty);
    expect(await code(cards.accept('x1', { cardVersion: 1, changes: {} }, 'k4'))).toBe('422 VALIDATION_FAILED');
    expect(await code(cards.accept(cardId(205), { cardVersion: 1, changes: {} }, 'k5'))).toBe('409 INVALID_TRANSITION');
  });
});

describe('빈 칸 확인·미리 보기(M5-R17)', () => {
  it('남은 빈 칸을 칸마다 비우기로 확인받지 않으면 422 BLANKS_UNCONFIRMED. 미리 보기는 남은 빈 칸과 문자 판정만 알려 주고 아무것도 만들지 않는다', async () => {
    const { calendar, cards } = setup();
    expect(await cards.preview(cardId(204), { cardVersion: 1, changes: {} })).toMatchObject({ blanks: ['menu'], confirmationSms: { willSend: true } });
    expect(await cards.preview(cardId(203), { cardVersion: 1, changes: {} })).toMatchObject({ blanks: ['customerPhone'], confirmationSms: { willSend: false, reason: 'missing_phone' } });
    expect((await calendar.range('2026-12-08', '2026-12-09')).appointments.some(({ customerName }) => customerName === '고객M')).toBe(false);
    await expect(cards.accept(cardId(204), { cardVersion: 1, changes: {} }, 'k1')).rejects.toEqual(new HttpError(422, 'BLANKS_UNCONFIRMED', { fields: ['menu'] }));
    expect(await code(cards.accept(cardId(204), { cardVersion: 1, changes: {}, clearedBlanks: ['menu'] }, 'k1'))).toBe('ok');
    expect(await code(cards.preview(cardId(205), { cardVersion: 1, changes: {} }))).toBe('409 INVALID_TRANSITION');
    expect(await code(cards.preview(cardId(203), { cardVersion: 2, changes: {} }))).toBe('409 VERSION_CONFLICT');
  });
});

describe('대체·완료·치우기', () => {
  it('같은 손님의 예약 카드가 오면 그 손님의 문의는 대기에서 빠진다', () => {
    const { cards } = setup();
    const booking = cards.pending()[0] as BookingCard;
    cards.upsert({ ...booking, id: 'new', customer: { id: null, name: null, phone: '01000000205', hidden: false } });
    expect(cards.pending().some(({ id }) => id === cardId(205))).toBe(false);
  });

  it('같은 손님은 고객 id가 같거나 번호가 둘 다 있고 같을 때뿐이다 — 빈 칸끼리는 다른 손님', () => {
    const { cards } = setup();
    const booking = cards.pending()[0] as BookingCard;
    const inquiry = cards.pending()[4] as InquiryCard;
    cards.upsert({ ...inquiry, id: 'q-none', customer: { id: null, name: '고객P', phone: null, hidden: false } });
    cards.upsert({ ...booking, id: 'b-none', customer: { id: null, name: '고객Q', phone: null, hidden: false } });
    expect(cards.pending().some(({ id }) => id === 'q-none')).toBe(true);
    // 번호 없이 고객 id만 있는 손님(네이버)도 같은 id면 대체한다.
    cards.upsert({ ...inquiry, id: 'q-id', customer: { id: cardId(701), name: '고객R', phone: null, hidden: false } });
    cards.upsert({ ...booking, id: 'b-id', channel: 'naver', customer: { id: cardId(701), name: '고객R', phone: null, hidden: false } });
    expect(cards.pending().some(({ id }) => id === 'q-id')).toBe(false);
  });

  it('문의 완료는 문의만, 치우기는 예약·문의 모두. 버전을 보고 같은 키는 한 번만 처리한다', async () => {
    const { cards } = setup();
    expect(await code(cards.complete(cardId(201), 1, 'c1'))).toBe('409 INVALID_TRANSITION');
    expect(await code(cards.complete(cardId(205), 2, 'c2'))).toBe('409 VERSION_CONFLICT');
    expect(await code(cards.complete(cardId(205), 1, 'c3'))).toBe('ok');
    expect(await code(cards.complete(cardId(205), 1, 'c3'))).toBe('ok');
    expect(await code(cards.dismiss(cardId(201), 1, 'd1'))).toBe('ok');
    expect(await code(cards.dismiss(cardId(206), 1, 'd2'))).toBe('ok');
    expect(cards.pending().map(({ id }) => id)).toEqual([cardId(202), cardId(203), cardId(204), cardId(207), cardId(208), cardId(961)]);
  });

  it('가짜 홈 목록은 대기 카드를 완료 카드 앞에 붙인다', async () => {
    const { cards } = setup();
    const { items } = await createMockActions(() => cards.pending()).list();
    expect(items.slice(0, 9).map(({ id }) => id)).toEqual(cards.pending().map(({ id }) => id));
    expect(items.length).toBeGreaterThan(9);
  });
});
