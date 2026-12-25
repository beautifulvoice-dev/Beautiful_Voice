import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CARD_TEXT_LIMITS, clip, matchMenu, menuKey, planRoute, readCardWhen, type RouteInput } from '../src/routing.ts';
import type { ResolvedAction } from '../src/text-judgment.ts';
import { fromLocal, readWhen } from '../src/when.ts';

// 기준: 2026-12-17(목) 20:05 서울. 글·이름은 합성.
const TZ = 'Asia/Seoul';
const NOW = new Date('2026-12-17T20:05:00+09:00');
const at = (local: string) => new Date(`${local}:00+09:00`);

describe('readWhen — 서버가 날짜 다시 읽기', () => {
  const cases: [string, string | null, string | null][] = [
    ['내일 오후 3시', '2026-12-18', '15:00'],
    ['내일모레 2시 반', '2026-12-19', '14:30'],
    ['토요일 11시', '2026-12-19', '11:00'],
    ['다음주 화요일 오후 3시', '2026-12-22', '15:00'],
    ['이번주 금요일', '2026-12-18', null],
    ['목요일', null, null],
    ['12월 24일 저녁 7시', '2026-12-24', '19:00'],
    ['1/3 10:30', '2027-01-03', '10:30'],
    ['20일 4시', '2026-12-20', '16:00'],
    ['15일', '2027-01-15', null],
    // 날짜 숫자와 요일을 함께 말함 — 맞으면 가까운 요일이 아니라 숫자의 날
    ['29일 화요일 5시 반', '2026-12-29', '17:30'],
    ['화요일 29일 5시 반', '2026-12-29', '17:30'],
    ['29일 날 5시 반에 화요일', '2026-12-29', '17:30'],
    ['27일 일요일', '2026-12-27', null],
    ['24일 목요일 2시', '2026-12-24', '14:00'],
    ['5일 화요일 2시', '2027-01-05', '14:00'],
    ['3일 뒤 오전 10시', '2026-12-20', '10:00'],
    // 쌍점으로 쓴 시각도 "시"와 같은 규칙 — 0을 붙이면 24시간 표기
    ['20일 4:30', '2026-12-20', '16:30'],
    ['20일 오후 4:30', '2026-12-20', '16:30'],
    ['내일 새벽 4:30', '2026-12-18', '04:30'],
    ['내일 04:30', '2026-12-18', '04:30'],
    ['내일 0:30', '2026-12-18', '00:30'],
    ['내일 16:30', '2026-12-18', '16:30'],
    ['내일 8:30', '2026-12-18', '08:30'],
    // 달력에 없는 날
    ['2월 30일 2시', null, '14:00'],
    ['아무 때나', null, null],
  ];
  for (const [text, date, time] of cases) {
    it(`${text} → ${date} ${time}`, () => assert.deepEqual(readWhen(text, NOW, TZ), { date, time }));
  }
  it('일요일에 말한 "이번주 화요일"은 다가오는 화요일, 평일에 말하면 그 주 그대로', () => {
    const sunday = at('2026-12-20T12:00');
    assert.equal(readWhen('이번주 화요일 7시', sunday, TZ).date, '2026-12-22');
    assert.equal(readWhen('이번주 일요일', sunday, TZ).date, '2026-12-20');
    assert.equal(readWhen('이번주 화요일', NOW, TZ).date, '2026-12-15');
  });
  it('다음 달에 없는 날은 다음 달 초로 넘기지 않는다', () => {
    assert.equal(readWhen('30일', at('2027-01-31T12:00'), TZ).date, null);
  });
  it('현지 시각 ↔ UTC', () => {
    assert.equal(fromLocal('2026-12-19', '14:00', TZ).toISOString(), '2026-12-19T05:00:00.000Z');
    assert.equal(fromLocal('2026-07-01', '09:00', 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z');
  });
});

describe('readCardWhen — 모델 값과 견주기', () => {
  it('같으면 그 시각, 다르면 timeCheck(둘 다 보여 줌, D-157)', () => {
    assert.deepEqual(readCardWhen({ whenText: '토요일 2시', date: '2026-12-19', time: '14:00' }, { receivedAt: NOW, timeZone: TZ }),
      { startAt: at('2026-12-19T14:00'), timeCheck: null });
    assert.deepEqual(readCardWhen({ whenText: '다음주 화요일 3시', date: '2026-12-15', time: '15:00' }, { receivedAt: NOW, timeZone: TZ }),
      { startAt: null, timeCheck: { ruleStartAt: at('2026-12-22T15:00'), modelStartAt: at('2026-12-15T15:00') } });
  });
  it('날짜 숫자와 요일이 맞으면 확인 없이 그 시각, 어긋나면 timeCheck', () => {
    const read = (whenText: string) => readCardWhen({ whenText, date: '2026-12-29', time: '17:30' }, { receivedAt: NOW, timeZone: TZ });
    assert.deepEqual(read('29일 화요일 5시 반'), { startAt: at('2026-12-29T17:30'), timeCheck: null });
    assert.deepEqual(read('29일 월요일 5시 반'),
      { startAt: null, timeCheck: { ruleStartAt: at('2026-12-21T17:30'), modelStartAt: at('2026-12-29T17:30') } });
    // 받은 날과 같은 요일(목)이어도 어긋남을 놓치지 않는다
    assert.deepEqual(read('29일 목요일 5시 반').timeCheck?.ruleStartAt, at('2026-12-24T17:30'));
  });
  it('규칙이 못 읽으면 모델 값 그대로, 날짜만 있으면 시각 없음', () => {
    assert.deepEqual(readCardWhen({ whenText: '그때 그 시간', date: '2026-12-19', time: '14:00' }, { receivedAt: NOW, timeZone: TZ }).startAt, at('2026-12-19T14:00'));
    assert.deepEqual(readCardWhen({ whenText: '토요일', date: '2026-12-19', time: null }, { receivedAt: NOW, timeZone: TZ }), { startAt: null, timeCheck: null });
  });
});

describe('matchMenu', () => {
  const menus = [{ id: 'm1', name: '수분관리', aliases: ['수분'] }, { id: 'm2', name: '윤곽관리', aliases: [] }];
  it('이름·별칭 같음 → 메뉴, 품음 → 메뉴 확인, 없음 → 적힌 이름만', () => {
    assert.deepEqual(matchMenu('수분 관리', menus), { menuId: 'm1', menuText: '수분 관리', menuCheck: false });
    assert.deepEqual(matchMenu('윤곽관리 30분 코스', menus), { menuId: 'm2', menuText: '윤곽관리 30분 코스', menuCheck: true });
    assert.deepEqual(matchMenu('왁싱', menus), { menuId: null, menuText: '왁싱', menuCheck: true });
    assert.deepEqual(matchMenu(null, menus), { menuId: null, menuText: null, menuCheck: false });
  });
});

const action = (fields: Partial<ResolvedAction>): ResolvedAction => ({
  key: 'a1', kind: 'booking_create', summary: '문자로 예약 요청', nameHint: null, whenText: null, date: null, time: null,
  durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', refersToId: null, ...fields,
});
const base = (fields: Partial<RouteInput>): RouteInput => ({
  timeZone: TZ, receivedAt: NOW, knownCustomer: true, actions: [], openCards: [], dismissedStarts: [], appointments: [], menus: [], ...fields,
});
const appt = (id: string, local: string) => ({ id, version: 3, startAt: at(local), durationMin: 60, status: 'scheduled', menuId: null });
const opsOf = (input: RouteInput) => planRoute(input).ops.map((op) => op.op);

describe('planRoute — 설계 6절 표', () => {
  it('할 일이 없으면 등록 고객은 맥락, 모르는 번호는 예약 무관(K-R8)', () => {
    assert.deepEqual(planRoute(base({})), { ops: [], status: 'context', filterReason: null });
    assert.deepEqual(planRoute(base({ knownCustomer: false })), { ops: [], status: 'ignored', filterReason: 'judged_non_booking' });
  });

  it('새 예약: 후보 시각마다 등록 카드(K-R1), 같은 시각 둘은 한 장, 원장이 치운 시각은 다시 만들지 않음(K-R6)', () => {
    const plan = planRoute(base({
      dismissedStarts: [at('2026-12-20T11:00')],
      actions: [
        action({ key: 'a1', date: '2026-12-19', time: '14:00' }),
        action({ key: 'a2', date: '2026-12-19', time: '15:00' }),
        action({ key: 'a3', date: '2026-12-19', time: '14:00' }),
        action({ key: 'a4', date: '2026-12-20', time: '11:00' }),
      ],
    }));
    assert.deepEqual(plan.ops.map((op) => op.op === 'create_registration' && [op.actionKey, op.startAt?.toISOString()]),
      [['a1', '2026-12-19T05:00:00.000Z'], ['a2', '2026-12-19T06:00:00.000Z']]);
    assert.equal(plan.status, 'structured');
  });

  it('대기 등록 카드 c1을 가리키면: 시각이 다르면 고치고, 같으면 근거만 더한다(K-R3)', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    const ref = { kind: 'card' as const, id: 'card-1' };
    assert.deepEqual(planRoute(base({ openCards, actions: [action({ refersTo: 'c1', refersToId: ref, date: '2026-12-19', time: '14:00' })] })).ops,
      [{ op: 'add_reference', cardId: 'card-1', note: 'same' }]);
    const moved = planRoute(base({ openCards, actions: [action({ kind: 'booking_change', refersTo: 'c1', refersToId: ref, whenText: '화요일 2시', date: '2026-12-22', time: '14:00' })] })).ops[0];
    assert.equal(moved?.op, 'update_registration');
    assert.deepEqual(moved?.op === 'update_registration' && moved.startAt, at('2026-12-22T14:00'));
  });

  it('카드 칸 한도에 맞춰 자른다 — 요약 200·시술명 100·이름 50(#321·#322 리뷰)', () => {
    assert.equal(clip('  짧은 글 ', 10), '짧은 글');
    assert.equal(clip('가'.repeat(12), 10), `${'가'.repeat(9)}…`);
    const long = (n: number) => '가'.repeat(n);
    const [op] = planRoute(base({ actions: [action({ date: '2026-12-24', time: '15:00',
      summary: long(210), menuHint: long(150), nameHint: long(60) })] })).ops;
    assert.ok(op?.op === 'create_registration');
    assert.equal([...op.summary].length, CARD_TEXT_LIMITS.summary);
    assert.equal([...op.menuText!].length, CARD_TEXT_LIMITS.menuText);
    assert.equal([...op.nameHint!].length, CARD_TEXT_LIMITS.nameHint);
  });

  it('같은 시각 대기 카드가 이미 있으면 refersTo가 없어도 새로 만들지 않는다', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    assert.deepEqual(opsOf(base({ openCards, actions: [action({ date: '2026-12-19', time: '14:00' })] })), ['add_reference']);
  });

  it('변경·취소: b1이면 그 예약, 없으면 날짜로 찾고 여럿이면 후보, 하나도 없으면 문의 카드(D-146·D-147)', () => {
    const appointments = [appt('ap-1', '2026-12-23T11:00'), appt('ap-2', '2026-12-26T11:00')];
    const toB1 = planRoute(base({ appointments, actions: [action({ kind: 'booking_cancel', refersTo: 'b1', refersToId: { kind: 'appointment', id: 'ap-2' } })] })).ops[0];
    assert.deepEqual(toB1?.op === 'create_cancel' && toB1.target?.id, 'ap-2');
    const byDate = planRoute(base({ appointments, actions: [action({ kind: 'booking_change', date: '2026-12-24', time: '15:00', target: { whenText: '23일', date: '2026-12-23', time: null } })] })).ops[0];
    assert.deepEqual(byDate?.op === 'create_change' && [byDate.target?.id, byDate.startAt?.toISOString()], ['ap-1', '2026-12-24T06:00:00.000Z']);
    const many = planRoute(base({ appointments, actions: [action({ kind: 'booking_cancel' })] })).ops[0];
    assert.deepEqual(many?.op === 'create_cancel' && [many.target, many.candidates.map((c) => c.id)], [null, ['ap-1', 'ap-2']]);
    const change = action({ kind: 'booking_change', date: '2026-12-24', time: '15:00' });
    const inquiry = [{ op: 'create_inquiry', actionKey: 'a1', summary: '문자로 예약 요청', nameHint: null, askedStartAt: at('2026-12-24T15:00'), request: 'change' }];
    assert.deepEqual(planRoute(base({ actions: [change] })).ops, inquiry);
    assert.deepEqual(planRoute(base({ knownCustomer: false, actions: [change] })).ops, inquiry);
    // 옮길 후보 시각이 여럿이어도 대상이 같으면 한 장, 대상이 다르면 대상마다 한 장.
    const to = (key: string, date: string, from: string) => action({ key, kind: 'booking_change', date, time: '15:00', target: { whenText: null, date: from, time: null } });
    assert.deepEqual(planRoute(base({ actions: [to('a1', '2026-12-24', '2026-12-21'), to('a2', '2026-12-28', '2026-12-21'), to('a3', '2026-12-29', '2026-12-22')] }))
      .ops.map((op) => op.op === 'create_inquiry' && op.actionKey), ['a1', 'a3']);
    // 새 예약 요청 카드가 대기 중이어도 덮어쓰지 않고 따로 남긴다.
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    assert.deepEqual(planRoute(base({ openCards, actions: [change] })).ops, inquiry);
  });

  it('취소인데 대상 예약이 없으면 대기 등록 카드에 참조(닫지 않음), 그것도 없으면 문의 카드(D-146)', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    assert.deepEqual(planRoute(base({ openCards, actions: [action({ kind: 'booking_cancel' })] })).ops, [{ op: 'add_reference', cardId: 'card-1', note: 'cancel_requested' }]);
    assert.deepEqual(opsOf(base({ actions: [action({ kind: 'booking_cancel' })] })), ['create_inquiry']);
  });

  it('문의 뒤 예약 카드가 생기면 문의는 대체(K-R4), 대기 문의가 있으면 새 문의는 그 카드에 참조', () => {
    const openCards = [{ id: 'inq-1', kind: 'inquiry' as const, startAt: null }];
    assert.deepEqual(opsOf(base({ openCards, actions: [action({ date: '2026-12-19', time: '14:00' })] })), ['create_registration', 'supersede_inquiry']);
    assert.deepEqual(planRoute(base({ openCards, actions: [action({ kind: 'inquiry' })] })).ops, [{ op: 'add_reference', cardId: 'inq-1', note: 'same' }]);
  });

  it('대상 없는 변경인데 서버와 모델이 시각을 다르게 읽으면 물어본 시각을 비운다', () => {
    const change = action({ kind: 'booking_change', whenText: '다음주 화요일 오후 3시', date: '2026-12-29', time: '15:00' });
    assert.notEqual(readCardWhen(change, base({})).timeCheck, null);
    const [op] = planRoute(base({ actions: [change] })).ops;
    assert.deepEqual(op?.op === 'create_inquiry' && [op.askedStartAt, op.request], [null, 'change']);
  });

  it('대상을 못 찾은 변경·취소 문의는 다른 새 예약으로 끝나지 않는다. 변경은 그 문의를 이어받은 예약만 끝낸다(D-88)', () => {
    const waiting = (request?: 'change' | 'cancel') => [{ id: 'inq-1', kind: 'inquiry' as const, startAt: null, request }];
    const booking = action({ date: '2026-12-19', time: '14:00' });
    const takeover = { ...booking, refersTo: 'c1', refersToId: { kind: 'card' as const, id: 'inq-1' } };
    const superseded = (request: 'change' | 'cancel' | undefined, next: ResolvedAction) => opsOf(base({ openCards: waiting(request), actions: [next] })).includes('supersede_inquiry');
    assert.deepEqual([superseded('change', booking), superseded('cancel', booking), superseded(undefined, booking)], [false, false, true]);
    assert.deepEqual([superseded('change', takeover), superseded('cancel', takeover), superseded(undefined, takeover)], [true, false, true]);
    // 질문 문의가 함께 있으면 그것만 끝낸다.
    const both = [...waiting('cancel'), { id: 'inq-2', kind: 'inquiry' as const, startAt: null }];
    assert.deepEqual(planRoute(base({ openCards: both, actions: [booking] })).ops.flatMap((op) => op.op === 'supersede_inquiry' ? [op.cardId] : []), ['inq-2']);
  });

  it('원장 제안(proposed)은 카드 없이 맥락, 손님 거절(declined)은 대기 카드에 참조만', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    assert.deepEqual(planRoute(base({ actions: [action({ agreement: 'proposed', date: '2026-12-19', time: '14:00' })] })).status, 'context');
    assert.deepEqual(planRoute(base({ openCards, actions: [action({ agreement: 'declined', refersTo: 'c1', refersToId: { kind: 'card', id: 'card-1' } })] })).ops,
      [{ op: 'add_reference', cardId: 'card-1', note: 'declined' }]);
  });

  it('예정 예약 취소에 declined가 붙어도 취소 카드를 만든다(X20) — 대기 카드를 가리킨 거절은 그대로', () => {
    const appointments = [appt('ap-1', '2026-12-19T14:00'), appt('ap-2', '2026-12-24T12:00')];
    const toB2 = planRoute(base({ appointments, actions: [action({ kind: 'booking_cancel', agreement: 'declined', refersTo: 'b2', refersToId: { kind: 'appointment', id: 'ap-2' } })] })).ops[0];
    assert.deepEqual(toB2?.op === 'create_cancel' && toB2.target?.id, 'ap-2');
    const byDate = planRoute(base({ appointments, actions: [action({ kind: 'booking_cancel', agreement: 'declined', target: { whenText: '목요일', date: '2026-12-24', time: null } })] })).ops[0];
    assert.deepEqual(byDate?.op === 'create_cancel' && byDate.target?.id, 'ap-2');
    // 대기 등록 카드를 가리키면 거절 표시(D-176).
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-19T14:00') }];
    assert.deepEqual(planRoute(base({ openCards, actions: [action({ kind: 'booking_cancel', agreement: 'declined', refersTo: 'c1', refersToId: { kind: 'card', id: 'card-1' } })] })).ops,
      [{ op: 'add_reference', cardId: 'card-1', note: 'declined' }]);
    // 변경·등록의 거절은 여전히 카드를 만들지 않는다.
    assert.deepEqual(planRoute(base({ appointments, actions: [action({ kind: 'booking_change', agreement: 'declined', refersTo: 'b2', refersToId: { kind: 'appointment', id: 'ap-2' } })] })).ops, []);
  });

  it('취소할 예약을 못 찾으면 declined여도 문의 카드로 남긴다(D-146) — 같은 연락의 질문은 따로 한 장(M4-R11)', () => {
    const today = { whenText: '오늘', date: '2026-12-17', time: null };
    const plan = planRoute(base({ actions: [
      action({ key: 'a1', kind: 'booking_cancel', agreement: 'declined', target: today, summary: '오늘 예약 취소' }),
      action({ key: 'a2', kind: 'inquiry', date: '2026-12-23', time: '19:00', summary: '다음 예약 확인' }),
    ] }));
    assert.deepEqual(plan.ops.map((op) => [op.op, 'summary' in op && op.summary]), [['create_inquiry', '오늘 예약 취소'], ['create_inquiry', '다음 예약 확인']]);
    // 어느 예약인지 말하지 않아도 남긴다.
    assert.deepEqual(opsOf(base({ actions: [action({ kind: 'booking_cancel', agreement: 'declined' })] })), ['create_inquiry']);
    // 원장 제안을 거절한 말은 여전히 카드 없음.
    assert.deepEqual(opsOf(base({ actions: [action({ agreement: 'declined', date: '2026-12-18', time: '15:00' })] })), []);
  });

  it('취소를 말한 날이 대기 등록 카드의 날과 다르면 그 카드에 취소 표시를 붙이지 않는다', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-29T15:00') }];
    const cancel = (date: string | null) => planRoute(base({ openCards, actions: [action({ kind: 'booking_cancel', agreement: 'declined', target: { whenText: null, date, time: null } })] })).ops;
    assert.deepEqual(cancel('2026-12-17').map((op) => op.op), ['create_inquiry']);
    assert.deepEqual(cancel('2026-12-29'), [{ op: 'add_reference', cardId: 'card-1', note: 'cancel_requested' }]);
    assert.deepEqual(cancel(null), [{ op: 'add_reference', cardId: 'card-1', note: 'cancel_requested' }]);
  });

  it('답변 보류(M10-03): 대기 등록 카드를 가리킨 proposed는 카드를 건드리지 않는다 — "손님이 거절함" 표시 없음', () => {
    const openCards = [{ id: 'card-1', kind: 'booking_registration' as const, startAt: at('2026-12-23T17:00') }];
    const plan = planRoute(base({ openCards, actions: [action({
      agreement: 'proposed', whenText: '23일 5시', date: '2026-12-23', time: '17:00', refersTo: 'c1', refersToId: { kind: 'card', id: 'card-1' },
    })] }));
    assert.deepEqual(plan.ops, []);
    assert.equal(plan.status, 'context');
  });

  it('조율하다 끝난 통화는 문의 카드 한 장 — 글의 제안과 대기 등록 카드는 전과 같다', () => {
    const offer = action({ agreement: 'proposed', whenText: '오늘 7시 반', date: '2026-12-17', time: '19:30' });
    assert.deepEqual(planRoute(base({ onCall: true, actions: [offer, action({ key: 'a2', agreement: 'proposed', date: '2026-12-18', time: '15:00' })] })).ops,
      [{ op: 'create_inquiry', actionKey: 'a1', summary: '문자로 예약 요청', nameHint: null, askedStartAt: at('2026-12-17T19:30') }]);
    assert.deepEqual(opsOf(base({ onCall: true, actions: [action({ kind: 'inquiry', agreement: 'declined' })] })), ['create_inquiry']);
    assert.deepEqual(opsOf(base({ actions: [offer] })), [], '글의 제안은 맥락');
    // 같은 통화에서 다른 시각으로 합의했거나 문의가 따로 있으면 겹쳐 만들지 않는다
    assert.deepEqual(opsOf(base({ onCall: true, actions: [offer, action({ key: 'a2', agreement: 'agreed', date: '2026-12-18', time: '15:00' })] })), ['create_registration']);
    assert.deepEqual(opsOf(base({ onCall: true, actions: [offer, action({ key: 'a2', kind: 'inquiry' })] })), ['create_inquiry']);
    // 대기 문의 카드에는 근거만, 대기 등록 카드는 그대로
    const c1 = { refersTo: 'c1', refersToId: { kind: 'card' as const, id: 'card-1' } };
    assert.deepEqual(planRoute(base({ onCall: true, openCards: [{ id: 'card-1', kind: 'inquiry', startAt: null }], actions: [{ ...offer, ...c1 }] })).ops,
      [{ op: 'add_reference', cardId: 'card-1', note: 'same' }]);
    assert.deepEqual(opsOf(base({ onCall: true, openCards: [{ id: 'card-1', kind: 'booking_registration', startAt: at('2026-12-19T14:00') }], actions: [{ ...offer, ...c1 }] })), []);
    assert.deepEqual(opsOf(base({ onCall: true, actions: [action({ agreement: 'declined' })] })), [], '예약을 거절한 통화는 카드 없음');
  });

  it('"8시 반": 저녁 이야기가 있고 모델도 저녁이면 그대로, 근거가 없거나 아침 이야기가 있으면 시각 확인', () => {
    const read = (contactText: string | null, time = '20:30', whenText = '토요일 8시 반') =>
      readCardWhen({ whenText, date: '2026-12-19', time }, { receivedAt: NOW, timeZone: TZ, contactText });
    assert.deepEqual(read('토요일 늦게라도 될까요? 8시 반에 오세요.'), { startAt: at('2026-12-19T20:30'), timeCheck: null });
    assert.notEqual(read('토요일 8시 반에 오세요.').timeCheck, null);
    assert.notEqual(read('저녁은 안 되고 아침 8시 반에 오세요.').timeCheck, null);
    assert.notEqual(read('늦게 오셔도 돼요.', '20:30', '토요일 아침 8시 반').timeCheck, null);
    assert.notEqual(read('늦게 오셔도 돼요.', '21:30').timeCheck, null);
    assert.deepEqual(read('6시 퇴근이라 여유롭게 8시 반에 갈게요!'), { startAt: at('2026-12-19T20:30'), timeCheck: null });
    assert.notEqual(read('저녁은 안 되고 8시 반은 괜찮아요.').timeCheck, null, '저녁을 부정한 말은 근거가 아니다');
    assert.notEqual(read('저녁에 될까요? 저녁은 안 되고 8시 반은 괜찮아요.').timeCheck, null);
    assert.equal(read('늦게는 안 되는 거죠? 아니에요, 늦게라도 오세요. 8시 반이요.').timeCheck, null, '마지막 말이 저녁이면 저녁');
    assert.notEqual(read('늦게 연락드려 죄송해요. 8시 반에 갈게요.').timeCheck, null, '연락이 늦었다는 말은 근거가 아니다');
    for (const later of ['저녁에 다시 전화드릴게요.', '밤에 연락 주세요.', '이따 저녁에 제가 다시 연락드릴게요.', '퇴근 후에 문자 드릴게요.']) {
      assert.notEqual(read(`8시 반에 갈게요. ${later}`).timeCheck, null, `나중에 연락한다는 말은 근거가 아니다: ${later}`);
    }
    for (const visit of ['저녁에 봐요.', '저녁에 갈게요.', '퇴근하고 바로 갈게요.']) {
      assert.equal(read(`8시 반이요. ${visit}`).timeCheck, null, `저녁에 온다는 말: ${visit}`);
    }
    assert.notEqual(read(null).timeCheck, null);
    assert.deepEqual(read('늦게 오셔도 돼요.', '08:30'), { startAt: at('2026-12-19T08:30'), timeCheck: null });
  });

  it('모델과 규칙의 날짜가 다르면 카드는 timeCheck로 만든다', () => {
    const [op] = planRoute(base({ actions: [action({ whenText: '다음주 화요일 3시', date: '2026-12-15', time: '15:00' })] })).ops;
    assert.ok(op?.op === 'create_registration' && op.startAt === null && op.timeCheck?.ruleStartAt?.getTime() === at('2026-12-22T15:00').getTime());
  });
});

describe('상담만 메뉴 (C-R2, AC-AGT-20)', () => {
  const consult = { id: 'c1', name: '피부 상담', aliases: [] };
  const care = { id: 'm1', name: '수분 관리', aliases: [] };
  it('상담 메뉴가 하나면 그 메뉴(메뉴 확인 없음)', () => {
    assert.deepEqual(matchMenu('상담만', [care, consult]), { menuId: 'c1', menuText: '상담만', menuCheck: false });
  });
  it('상담 메뉴가 없으면 메뉴를 비우고 상담 표시', () => {
    assert.deepEqual(matchMenu('상담', [care]), { menuId: null, menuText: null, menuCheck: false, consult: true });
  });
  it('이름이 정확히 같은 메뉴가 먼저, 상담 메뉴가 여럿이면 메뉴 확인', () => {
    assert.equal(matchMenu('상담', [{ id: 'c0', name: '상담', aliases: [] }, consult]).menuId, 'c0');
    assert.equal(matchMenu('상담만', [consult, { id: 'c2', name: '두피 상담', aliases: [] }]).menuCheck, true);
  });
  it('"상담 후 복부 관리"처럼 시술이 함께면 상담만이 아니다', () => {
    assert.equal(matchMenu('상담 후 복부 관리', [care]).consult, undefined);
  });
});

describe('메뉴 맞추기 5단계 (M4-R9, D-155)', () => {
  const menus = [
    { id: 'a', name: '슬리밍 복부', aliases: [] },
    { id: 'b', name: '수분 관리', aliases: ['물광'] },
    { id: 'c', name: '여드름(압출) 케어', aliases: [] },
    { id: 'd', name: '진정 관리', aliases: [] },
  ];
  const pick = (hint: string) => { const m = matchMenu(hint, menus); return [m.menuId, m.menuCheck]; };
  it('① 글자가 같음 · ② 띄어쓰기·기호를 빼면 같음 · ③ 별칭 → 그 메뉴', () => {
    assert.deepEqual(pick('수분 관리'), ['b', false]);
    assert.deepEqual(pick('여드름 압출 케어'), ['c', false]);
    assert.deepEqual(pick('물광!'), ['b', false]);
  });
  it('④ 한쪽이 다른 쪽을 포함하는 메뉴가 하나 → 추천(메뉴 확인)', () => {
    assert.deepEqual(pick('슬리밍'), ['a', true]);
    assert.deepEqual(pick('진정 관리 받고 싶어요'), ['d', true]);
  });
  it('⑤ 첫 낱말이 같은 메뉴가 하나 → 추천. AC-AGT-19 "복부 관리" → 슬리밍 복부', () => {
    assert.deepEqual(pick('복부 관리'), ['a', true]);
    assert.deepEqual(pick('여드름 관리'), ['c', true]);
  });
  it('⑤ 한 글자 첫 낱말("등 관리"의 "등")을 빼고 다음 낱말("관리")을 첫 낱말로 삼지 않는다(dev 12/20)', () => {
    const shop = [...menus, { id: 'e', name: '등 관리', aliases: [] }];
    assert.deepEqual(matchMenu('얼굴 관리', shop), { menuId: null, menuText: '얼굴 관리', menuCheck: true });
    assert.deepEqual(matchMenu('등 관리 받을게요', shop), { menuId: 'e', menuText: '등 관리 받을게요', menuCheck: true }, '④ 포함은 그대로');
    assert.equal(matchMenu('복부 관리', shop).menuId, 'a', 'AC-AGT-19 그대로');
  });
  it('후보가 여럿이거나 없으면 못 맞춤 — 적힌 이름 + 메뉴 확인', () => {
    assert.deepEqual(matchMenu('관리', menus), { menuId: null, menuText: '관리', menuCheck: true });
    assert.deepEqual(matchMenu('네일', menus), { menuId: null, menuText: '네일', menuCheck: true });
  });
  it('menuKey는 띄어쓰기·기호를 빼고 소문자로', () => {
    assert.equal(menuKey(' 여드름(압출) 케어 '), '여드름압출케어');
    assert.equal(menuKey('LED 관리'), 'led관리');
  });
});
