// A4 맥락·글 판정 요청 테스트. 손님·번호·글은 모두 합성이다.
// 기준 예시(멘토링 자료 3-1): 대기 카드 c1(12/19 토 14:00 수분관리)이 있는 손님이 "그거 화요일 걸로 바꿀 수 있어요?"
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_TOKEN_BUDGET, MAX_THREAD, maskNames, maskPhones, serializeContext, type ContextBundle, type ThreadEntry } from '../src/context.ts';
import { TEXT_RULE_VERSION, buildTextJudgmentRequest, readTextJudgmentAnswer, resolveRefersTo } from '../src/text-judgment.ts';

const kst = (iso: string) => new Date(`${iso}+09:00`);
const bundle = (fields: Partial<ContextBundle> = {}): ContextBundle => ({
  timeZone: 'Asia/Seoul',
  current: { id: 'contact-now', occurredAt: kst('2026-12-17T20:05:00'), channel: 'sms', from: 'customer', text: '그거 화요일 걸로 바꿀 수 있어요?' },
  thread: [
    { id: 'contact-1', occurredAt: kst('2026-12-16T14:02:00'), channel: 'sms', from: 'customer', text: '토요일 2시 수분관리 될까요?', summary: null },
    { id: 'contact-2', occurredAt: kst('2026-12-16T14:10:00'), channel: 'sms', from: 'owner', text: '네 가능해요', summary: null },
    { id: 'call-1', occurredAt: kst('2026-12-15T11:00:00'), channel: 'call', from: 'customer', text: null, summary: '수분관리 가격 문의, 안내함' },
  ],
  openCards: [{ id: 'card-uuid-1', kind: 'booking_registration', startAt: kst('2026-12-19T14:00:00'), menuName: '수분관리', checks: [] }],
  appointments: [{ id: 'appt-uuid-1', startAt: kst('2026-12-23T11:00:00'), menuName: '윤곽관리' }],
  menuNames: ['수분관리', '윤곽관리'],
  closedDates: ['2026-12-21'],
  knownCustomer: true,
  ...fields,
});

describe('맥락 줄 만들기 (설계 4-2절)', () => {
  const { text, openItemMap, contextIds } = serializeContext(bundle());

  it('지금 시각, 14일 달력(휴무 표시), 등록 고객 여부, 메뉴가 들어간다', () => {
    assert.match(text, /^지금: 2026-12-17\(목\) 20:05 \(Asia\/Seoul\)/);
    assert.match(text, /달력: 12\/17\(목\) 12\/18\(금\) .*12\/21\(월·휴무\) 12\/22\(화\) .*12\/30\(수\)$/m);
    assert.match(text, /등록 고객: 예/);
    assert.match(text, /메뉴: 수분관리, 윤곽관리/);
  });

  it('대기 카드는 c1, 예정 예약은 b1로만 보내고 실제 ID는 openItemMap에만 있다', () => {
    assert.match(text, /c1: 대기 카드 · 등록 · 12\/19\(토\) 14:00 수분관리/);
    assert.match(text, /b1: 예정 예약 · 12\/23\(수\) 11:00 윤곽관리/);
    assert.deepEqual(openItemMap, { c1: 'card-uuid-1', b1: 'appt-uuid-1' });
    assert.ok(!text.includes('card-uuid-1') && !text.includes('appt-uuid-1'));
  });

  it('앞 연락은 채널을 가리지 않고 오래된 것부터, 원장 글도 들어가고, 통화는 요약만', () => {
    const lines = text.split('\n');
    const call = lines.findIndex((l) => l.startsWith('[12/15(화) 11:00 통화 · 손님] 통화 요약: 수분관리 가격 문의'));
    const ask = lines.findIndex((l) => l === '[12/16(수) 14:02 문자 · 손님] 토요일 2시 수분관리 될까요?');
    const owner = lines.findIndex((l) => l === '[12/16(수) 14:10 문자 · 원장] 네 가능해요');
    assert.ok(call > 0 && call < ask && ask < owner, text);
    assert.ok(text.endsWith('지금 연락: [12/17(목) 20:05 문자 · 손님] 그거 화요일 걸로 바꿀 수 있어요?'));
  });

  it('판정에 쓴 연락 ID를 남긴다(지금 연락 포함)', () => {
    assert.deepEqual(contextIds, ['call-1', 'contact-1', 'contact-2', 'contact-now']);
  });

  it('맥락이 없는 첫 연락도 빈칸 없이 (없음)으로 보낸다', () => {
    const empty = serializeContext(bundle({ thread: [], openCards: [], appointments: [], knownCustomer: false }));
    assert.match(empty.text, /대기 카드·예정 예약:\n\(없음\)/);
    assert.match(empty.text, /앞 연락\(오래된 것부터\):\n\(없음\)/);
    assert.deepEqual(empty.openItemMap, {});
  });
});

describe('번호 가림 (S-R3)', () => {
  it('휴대폰·050·유선 번호는 가리고 날짜·시각·금액은 둔다', () => {
    assert.equal(maskPhones('010-1234-5678로 연락 주세요'), '[연락처]로 연락 주세요');
    assert.equal(maskPhones('01012345678'), '[연락처]');
    assert.equal(maskPhones('0504-123-4567 / 02-123-4567'), '[연락처] / [연락처]');
    assert.equal(maskPhones('12/19 14:00, 55,000원'), '12/19 14:00, 55,000원');
  });
  it('앞 연락과 지금 연락 모두 가린다', () => {
    const { text } = serializeContext(bundle({
      current: { ...bundle().current, text: '제 번호 010-0000-0000이에요' },
      thread: [{ id: 't', occurredAt: kst('2026-12-17T10:00:00'), channel: 'kakao', from: 'customer', text: '엄마 번호는 010 1111 2222', summary: null }],
    }));
    assert.ok(!/010/.test(text), text);
  });
  it('우리가 보낸 문자의 고객 이름은 [고객]으로 가리고, 손님이 쓴 이름은 둔다(#319 리뷰)', () => {
    assert.equal(maskNames('김하늘 님, 김하늘님 예약 확정', ['김하늘', ' ']), '[고객] 님, [고객]님 예약 확정');
    assert.equal(maskNames('이름 없음'), '이름 없음');
    const { text } = serializeContext(bundle({
      thread: [
        { id: 's', occurredAt: kst('2026-12-17T09:00:00'), channel: 'sms', from: 'system', text: '[매장] 김하늘 님 12/19 14:00 예약 확정', summary: null, maskNames: ['김하늘'] },
        { id: 'c', occurredAt: kst('2026-12-17T10:00:00'), channel: 'sms', from: 'customer', text: '김하늘인데 시간 바꿀 수 있나요', summary: null },
      ],
    }));
    assert.ok(text.includes('[고객] 님 12/19 14:00 예약 확정'), text);
    assert.ok(text.includes('김하늘인데 시간 바꿀 수 있나요'), text);
  });
});

describe('토큰 예산 (설계 4-3절)', () => {
  const many = (n: number, size: number): ThreadEntry[] => Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, occurredAt: kst(`2026-12-17T${String(8 + Math.floor(i / 6)).padStart(2, '0')}:${String((i % 6) * 10).padStart(2, '0')}:00`),
    channel: 'sms', from: 'customer', text: `합성 글 ${i} ${'가'.repeat(size)}`, summary: null,
  }));

  it('앞 연락은 최대 12건, 최신 것을 남긴다', () => {
    const { contextIds } = serializeContext(bundle({ thread: many(20, 5) }));
    assert.equal(contextIds.length, MAX_THREAD + 1);
    assert.equal(contextIds[0], 't8');
  });

  it('넘치면 오래된 앞 연락부터 빼고, 지금 연락과 대기 카드는 그대로 둔다', () => {
    const { text, contextIds } = serializeContext(bundle({ thread: many(12, 400) }));
    assert.ok(text.length <= CONTEXT_TOKEN_BUDGET, String(text.length));
    assert.ok(contextIds.length < 13 && contextIds.at(-1) === 'contact-now');
    assert.ok(contextIds.includes('t11'));
    assert.match(text, /c1: 대기 카드/);
    assert.match(text, /그거 화요일 걸로 바꿀 수 있어요\?$/);
  });

  it('앞 연락을 다 빼도 넘치면 통화 요약을 줄이고, 그다음 예정 예약을 3건으로 줄인다', () => {
    const appointments = Array.from({ length: 5 }, (_, i) => ({ id: `appt-${i}`, startAt: kst(`2026-12-2${i + 2}T11:00:00`), menuName: '윤곽관리' }));
    const long = bundle({ appointments, current: { ...bundle().current, text: '가'.repeat(2400) } });
    const { text, openItemMap } = serializeContext(long);
    assert.deepEqual(Object.keys(openItemMap), ['c1', 'b1', 'b2', 'b3']);
    assert.ok(text.endsWith('가'.repeat(2400)), '지금 연락은 자르지 않는다');
  });
});

describe('글 판정 요청과 답 읽기', () => {
  const request = buildTextJudgmentRequest(bundle());
  const answer = (value: unknown) => JSON.stringify(value);
  const action = {
    key: 'a1', kind: 'booking_create', summary: '문자로 대기 카드 시각을 12/22(화)로 변경 요청', nameHint: null,
    whenText: '화요일', date: '2026-12-22', time: null, durationMin: null, menuHint: null, target: null, refersTo: 'c1', agreement: 'requested',
  };

  it('요청에 판, 맥락, 스키마가 들어가고 지시문이 새 칸을 설명한다', () => {
    assert.equal(request.ruleVersion, TEXT_RULE_VERSION);
    assert.ok(request.user.startsWith(`ruleVersion: ${TEXT_RULE_VERSION}\n지금: `));
    for (const word of ['refersTo', 'agreement', 'threadState', '5분 늦어요', '앞선 후보 시각을 기존 예약 target으로 옮기지 않는다', '답변 보류', '원장이 안 된다고 한 시각', '구체적 시각이 없으면 inquiry', '이 규칙이 아니다', 'target은 null로 두지 않는다']) assert.ok(request.system.includes(word), word);
  });

  it('예시의 답: 대기 카드 c1을 가리키는 등록 항목 → 서버가 실제 카드 ID로 바꾼다', () => {
    const parsed = readTextJudgmentAnswer(answer({ ruleVersion: TEXT_RULE_VERSION, threadState: 'open', actions: [action] }), request);
    assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.errors));
    const [resolved] = resolveRefersTo(parsed.value, request.openItemMap);
    assert.deepEqual(resolved.refersToId, { kind: 'card', id: 'card-uuid-1' });
  });

  it('예정 예약 b1은 appointment로 바뀐다', () => {
    const cancel = { ...action, kind: 'booking_cancel', refersTo: 'b1', agreement: 'requested', date: null, target: { whenText: '수요일 11시', date: '2026-12-23', time: '11:00' } };
    const parsed = readTextJudgmentAnswer(answer({ ruleVersion: TEXT_RULE_VERSION, threadState: 'open', actions: [cancel] }), request);
    assert.ok(parsed.ok);
    assert.deepEqual(resolveRefersTo(parsed.value, request.openItemMap)[0].refersToId, { kind: 'appointment', id: 'appt-uuid-1' });
  });

  it('요청에 없는 c2를 쓰면 판정 실패(재시도)다 — 예약 무관으로 닫지 않는다', () => {
    const parsed = readTextJudgmentAnswer(answer({ ruleVersion: TEXT_RULE_VERSION, threadState: 'open', actions: [{ ...action, refersTo: 'c2' }] }), request);
    assert.deepEqual(parsed, { ok: false, errors: ['actions[0].refersTo:unknown_item'] });
  });

  it('통화 판 답은 받지 않는다', () => {
    const parsed = readTextJudgmentAnswer(answer({ ruleVersion: 'call-2026-12-18', threadState: 'open', actions: [action] }), request);
    assert.deepEqual(parsed, { ok: false, errors: ['ruleVersion:mismatch'] });
  });

  it('빈 글은 요청을 만들지 않는다', () => {
    assert.throws(() => buildTextJudgmentRequest(bundle({ current: { ...bundle().current, text: '  ' } })), RangeError);
  });
});
