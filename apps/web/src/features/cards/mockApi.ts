// 예약·문의 카드 가짜 저장소(합성 데이터). 수락하면 캘린더 가짜 저장소에 예약을 만든다(설계 20 D4) — 실제 구현은 캘린더를 부르지 않는다.
import type { CalendarApi } from '@/features/calendar/api';
import { shopIso, shortDate } from '@/features/calendar/bookingText';
import { addDays, shopDate, smsQuietHoursMorning } from '@/features/calendar/model';
import { HttpError } from '@/lib/http';
import { remainingBlanks, type BookingAcceptResult, type BookingCard, type BookingPreview, type CancelSmsResult, type CardCustomer, type CardsApi, type HomeCard, type InquiryCard } from './api';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export interface MockCards extends CardsApi {
  /** 대기 카드 — 가짜 홈 목록(createMockActions)이 앞에 붙인다. */
  pending(): HomeCard[];
  /** 새 연락이 온 것처럼 카드를 넣거나 바꾼다. 같은 손님의 예약 카드가 오면 그 손님의 문의는 대체돼 빠진다(M5-R16). */
  upsert(card: HomeCard): void;
  /** 취소 문자 카드 [수락]의 가짜 결과를 고른다(테스트·캡처). 없으면 지금 시각으로 쌓음·밤을 가른다. */
  cancelSmsResult?: CancelSmsResult;
}

export function seedHomeCards(today = shopDate(Date.now())): HomeCard[] {
  const at = (days: number, hhmm: string) => shopIso(addDays(today, days), hhmm);
  const received = at(0, '09:00');
  const booking = (n: number, fields: Partial<BookingCard>): BookingCard => ({
    id: id(n), kind: 'booking_registration', status: 'pending', cardVersion: 1, channel: 'sms', receivedAt: received,
    expiresAt: at(2, '09:00'), quickAcceptable: false, menuCheck: false, menuText: null, pastVisit: false,
    summary: '예약하고 싶어요', customer: { id: null, name: null, phone: null, hidden: false }, startAt: null, durationMin: null,
    menu: null, timeCheck: null, warnings: [], customerDeclined: false, nameMismatch: null, ...fields,
  });
  const inquiry = (n: number, fields: Partial<InquiryCard>): InquiryCard => ({
    id: id(n), kind: 'inquiry', status: 'pending', cardVersion: 1, channel: 'sms', receivedAt: received,
    expiresAt: at(2, '09:00'),
    summary: '시간 되는지 물어봤어요', customer: { id: null, name: null, phone: null, hidden: false }, askedStartAt: null,
    suggestedReply: 'available', relayed: false, customerDeclined: false, ...fields,
  });
  return [
    booking(201, { summary: '내일 오후 3시에 예약하고 싶어요', customer: { id: id(301), name: '고객K', phone: '01000000201', hidden: false }, startAt: at(1, '15:00'),
      menu: { id: 'm1', name: '수분 관리' } }),
    booking(202, { channel: 'call', summary: '모레 오전 11시로 잡아 달라는 통화', customer: { id: null, name: null, phone: '01000000202', hidden: false },
      startAt: at(1, '11:00'), timeCheck: { ruleStartAt: at(2, '11:00'), modelStartAt: at(1, '11:00') } }),
    booking(203, { channel: 'naver', summary: '네이버 예약 요청', customer: { id: null, name: '고객L', phone: null, hidden: false },
      startAt: at(2, '14:00'), menu: { id: 'm1', name: '수분 관리' } }),
    booking(204, { summary: '내일 오전 10시 가능할까요', customer: { id: id(304), name: '고객M', phone: '01000000204', hidden: false },
      startAt: at(1, '10:00'), warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: [id(404)] }] }),
    inquiry(205, { summary: '내일 저녁 7시 되나요', customer: { id: id(305), name: '고객N', phone: '01000000205', hidden: false }, askedStartAt: at(1, '19:00') }),
    inquiry(206, { summary: '이번 주 토요일 오후 되나요', customer: { id: null, name: null, phone: '01000000206', hidden: false },
      askedStartAt: at(3, '14:00'), suggestedReply: 'other_time' }),
    // 메뉴 확인(D-155): 추천으로 넣은 메뉴 / 끝까지 못 맞춰 연락에 적힌 이름만 있는 메뉴.
    booking(207, { summary: '모레 오후 4시에 리프팅 받고 싶어요', customer: { id: null, name: '고객U', phone: '01000000207', hidden: false },
      startAt: at(2, '16:00'), menu: { id: 'm2', name: '리프팅 관리' }, menuCheck: true, menuText: '리프팅' }),
    booking(208, { summary: '두피 케어 예약되나요', customer: { id: null, name: '고객V', phone: '01000000208', hidden: false },
      startAt: at(3, '11:00'), menuCheck: true, menuText: '두피 케어' }),
    // 취소 문자 카드(D-143): 되돌리기 가짜 저장소(revertMock)의 고객B 예약 id(901)·카드 id(961)과 맞춘다. 문구는 가짜 예시다(실제 문구는 서버가 만든다).
    { id: id(961), kind: 'booking_revert_sms', status: 'pending', cardVersion: 1, expiresAt: at(1, '11:00'), customer: { name: '고객B' }, appointment: { id: id(901), startAt: at(1, '11:00') },
      smsText: `[가짜 매장] 고객B님, ${shortDate(addDays(today, 1))} 11:00 예약 취소 안내 문자예요. (가짜 미리 보기)` },
  ];
}

/** 같은 손님(M5-R16): 고객 id가 같거나, 번호가 둘 다 있고 같다. 비어 있는 칸끼리는 같은 손님이 아니다. */
const sameCustomer = (a: CardCustomer, b: CardCustomer) =>
  (a.id !== null && a.id === b.id) || (a.phone !== null && a.phone === b.phone);

export function createMockCards(calendar: () => Pick<CalendarApi, 'createAppointment' | 'previewWarnings' | 'menus'> | null, seed = seedHomeCards()): MockCards {
  const cards = new Map(seed.map((card) => [card.id, card]));
  // 진행 중인 요청도 키별로 보관한다: 같은 키가 동시에 와도 예약은 한 번만 만든다. 실패하면 지워 같은 키로 다시 시도할 수 있다.
  const replays = new Map<string, Promise<BookingAcceptResult>>();
  // 수락 중인 카드: 다른 키로 같은 카드 수락이 동시에 오면 거절한다. 서버는 매장 쓰기 잠금 뒤 카드가 대기가 아니라 409를 준다.
  const accepting = new Set<string>();
  // 문의 완료·치우기: 같은 키로 다시 오면 처음 결과(성공)를 돌려준다.
  const closed = new Set<string>();
  // 새 손님 id는 줄지 않는 번호로 만든다 — 카드 수로 만들면 수락으로 카드가 빠진 뒤 다른 손님이 같은 id를 받는다.
  let newCustomers = 0;
  const close = async (cardId: string, cardVersion: number, key: string, kinds: HomeCard['kind'][]) => {
    if (closed.has(key)) return;
    const card = cards.get(cardId);
    if (!card || !kinds.includes(card.kind)) throw new HttpError(409, 'INVALID_TRANSITION');
    if (card.cardVersion !== cardVersion) throw new HttpError(409, 'VERSION_CONFLICT', { currentVersion: card.cardVersion });
    cards.delete(cardId);
    closed.add(key);
  };
  const booking = (cardId: string, cardVersion: number): BookingCard => {
    const card = cards.get(cardId);
    if (!card || card.kind !== 'booking_registration') throw new HttpError(409, 'INVALID_TRANSITION');
    if (card.cardVersion !== cardVersion) throw new HttpError(409, 'VERSION_CONFLICT', { currentVersion: card.cardVersion });
    return card;
  };
  const smsPlan = (phone?: string | null): BookingPreview['confirmationSms'] => ({ willSend: !!phone, reason: phone ? null : 'missing_phone', scheduledAt: null });
  const mock: MockCards = {
    async preview(cardId, { cardVersion, changes }) {
      const card = booking(cardId, cardVersion);
      // 고치지 않은 시각은 카드에 적힌 경고 그대로, 고친 시각은 수락이 만드는 예약과 같은 값(담당자 미지정·정리 0분)으로 다시 본다.
      const moved = changes.startAt && await calendar()?.previewWarnings({
        customerId: card.customer.id ?? undefined, staffId: null, startAt: changes.startAt, durationMin: card.durationMin ?? 60, cleanupMin: 0 });
      return { kind: 'booking_registration', blanks: remainingBlanks(card, changes), warnings: (moved || card.warnings) as BookingPreview['warnings'],
        confirmationSms: smsPlan(changes.customerPhone ?? card.customer.phone) };
    },
    // 가짜 원문: 카드 채널로 온 합성 글 한 건. 서버는 카드에 붙은 연락을 모두 내린다.
    async evidence(cardId) {
      const card = cards.get(cardId);
      if (!card || !('channel' in card) || !card.channel) return [];
      return [{ id: `${cardId}-1`, channel: card.channel, direction: 'inbound', occurredAt: card.receivedAt, text: `안녕하세요 원장님 (가짜 원문)\n${card.summary}` }];
    },
    menus: async () => (await calendar()?.menus()) ?? [],
    complete: (cardId, cardVersion, key) => close(cardId, cardVersion, key, ['inquiry']),
    dismiss: (cardId, cardVersion, key) => close(cardId, cardVersion, key, ['inquiry', 'booking_registration', 'booking_revert_sms', 'follow_up']),
    // 서버는 수락 때 원래 문자 상태·손님 번호를 다시 보고 쌓거나(밤이면 다음 08:00) 보내지 않는다(D-143). 가짜는 시계로 밤만 가린다.
    async resolveCancelSms(cardId, cardVersion, key) {
      await close(cardId, cardVersion, key, ['booking_revert_sms']);
      const morning = smsQuietHoursMorning(Date.now());
      const today = shopDate(Date.now());
      return mock.cancelSmsResult ?? { outcome: 'queued', scheduledFor: morning ? shopIso(morning === '내일' ? addDays(today, 1) : today, '08:00') : null };
    },
    async confirmNaverFollowUp(cardId, cardVersion, key) {
      await close(cardId, cardVersion, key, ['follow_up']);
      return { outcome: 'queued', scheduledFor: null };
    },
    pending: () => [...cards.values()],
    upsert(card) {
      if (card.kind === 'booking_registration') {
        for (const other of cards.values()) {
          if (other.kind === 'inquiry' && sameCustomer(other.customer, card.customer)) cards.delete(other.id);
        }
      }
      cards.set(card.id, card);
    },
    accept(cardId, request, key) {
      const replay = replays.get(key);
      if (replay) return replay;
      if (accepting.has(cardId)) return Promise.reject(new HttpError(409, 'INVALID_TRANSITION'));
      accepting.add(cardId);
      const run = acceptOnce(cardId, request);
      replays.set(key, run);
      // 끝나면 카드를 풀어 준다 — 실패했으면 다시 수락할 수 있다(성공이면 카드가 대기에서 빠져 409가 된다).
      run.then(() => accepting.delete(cardId), () => { accepting.delete(cardId); replays.delete(key); });
      return run;
    },
  };
  return mock;

  async function acceptOnce(cardId: string, { cardVersion, changes, clearedBlanks = [], nameCheck }: Parameters<MockCards['accept']>[1]): Promise<BookingAcceptResult> {
    const card = booking(cardId, cardVersion);
    if (card.nameMismatch && !nameCheck) throw new HttpError(422, 'NAME_UNCONFIRMED', card.nameMismatch);
    // 서버처럼 필수 칸과 시간 확인을 다시 본다(설계 20 Q2·Q3).
    const name = nameCheck?.choice === 'rename' ? nameCheck.name : changes.customerName ?? card.customer.name;
    const phone = changes.customerPhone ?? card.customer.phone;
    const startAt = changes.startAt ?? card.startAt;
    if (!startAt || (!name && !phone)) throw new HttpError(422, 'VALIDATION_FAILED');
    if (card.timeCheck && !changes.startAt) throw new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'startAt', code: 'REQUIRED' }] });
    // D-163: 추천으로 넣은 메뉴는 원장이 고른 메뉴가 와야 받는다. 못 맞춘 메뉴는 아래 빈 칸 확인을 따른다(D-164).
    // ASSUMPTION: 실제 서버가 메뉴 없이 온 수락을 어떤 오류로 막는지는 S05 수락 서버 확인 전.
    if (card.menuCheck && card.menu && !changes.menuId) throw new HttpError(422, 'VALIDATION_FAILED', { fields: [{ field: 'menu', code: 'REQUIRED' }] });
    // 남은 빈 칸은 원장이 칸마다 [비우기]로 확인한 것만 받는다(M5-R17).
    const unconfirmed = remainingBlanks(card, changes).filter((field) => !clearedBlanks.includes(field));
    if (unconfirmed.length) throw new HttpError(422, 'BLANKS_UNCONFIRMED', { fields: unconfirmed });
    const menu = changes.menuId ? (await calendar()?.menus())?.find((m) => m.id === changes.menuId) ?? null : card.menu;
    const customerId = card.customer.id ?? id(500 + ++newCustomers);
    const saved = await calendar()?.createAppointment({
      customerId, customerName: name ?? phone!, customerPhone: phone, menuName: menu?.name ?? null, menuId: menu?.id ?? null,
      staffId: null, startAt, durationMin: card.durationMin ?? 60, cleanupMin: 0, memo: null,
    });
    if (saved && !saved.ok) throw new HttpError(422, 'VALIDATION_FAILED', { reason: saved.reason });
    const result: BookingAcceptResult = { kind: 'booking_registration', outcome: 'accepted', appointmentId: saved?.value.id ?? id(600), customerId, startAt,
      warnings: (saved?.value.warnings ?? card.warnings) as BookingAcceptResult['warnings'],
      confirmationSms: smsPlan(phone) };
    cards.delete(cardId);
    return result;
  }
}
