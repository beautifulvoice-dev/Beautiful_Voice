// 가명 로그 CSV → 평가 세트 변환 검사. 합성 줄만 쓴다(실제 손님·번호 아님). 모델은 부르지 않는다.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildSuites, localAt, parseCsv, readAppointments, readLog } from '../eval/from-log.ts';
import { caseBundle } from '../eval/text-cases.ts';

const CSV = [
  '\uFEFF받은 시각,채널,받음/보냄,본문 또는 받아쓰기,보낸 사람 가명 ID,명단 손님 여부,실제로 생긴 일,예약 날짜,예약 시각',
  '2026-12-10 10:00,문자,받음,"토요일 2시 수분관리 될까요?",P001,아니오,신규 예약,2026-12-12,14:00',
  '2026-12-10 10:05,문자,보냄,"네 가능해요, 잡아 둘게요",P001,,,,',
  '2026-12-11 09:00,카카오톡,받음,"그거 3시로 바꿀 수 있어요?",P001,예,변경,2026-12-12,15:00',
  '2026-12-11 12:00,문자,받음,"인증번호 [000000]",S900,아니오,예약 무관,,',
  '2026-12-11 13:00,문자,받음,"주차 되나요",P002,아니오,,,',
  '2026-12-11 14:00,통화,받음,"원장: 네 합성 매장입니다.\n손님: 내일 예약 취소할게요.",P003,예,취소,2026-12-12,11:00',
  '2026-12-11 15:00,팩스,받음,"모르는 채널",P004,아니오,문의,,',
].join('\n');

describe('가명 로그 → 평가 세트', () => {
  it('CSV 따옴표 안 쉼표·줄바꿈과 BOM을 읽는다', () => {
    const table = parseCsv('a,b\n"x, y","1\n2"\n');
    assert.deepEqual(table, [['a', 'b'], ['x, y', '1\n2']]);
  });

  it('시각 표기를 매장 현지 시각으로 맞춘다', () => {
    assert.equal(localAt('2026.12.6 9:05'), '2026-12-06T09:05');
    assert.equal(localAt('2026-12-06T09:05:00'), '2026-12-06T09:05');
    assert.equal(localAt('어제'), null);
    // 오프셋이 붙은 값은 KST로 바꾼다.
    assert.equal(localAt('2026-12-06T00:05:00Z'), '2026-12-06T09:05');
    assert.equal(localAt('2026-12-06 09:05+09:00'), '2026-12-06T09:05');
  });

  it('정답이 있는 손님 연락만 사례가 되고, 모르는 채널 줄은 번호만 남긴다', () => {
    const { rows, skipped } = readLog(parseCsv(CSV));
    assert.deepEqual(skipped, [8]);
    const { texts, calls } = buildSuites(rows, ['수분관리']);
    // 통화도 글 세트에 들어간다 — 서버는 받아쓴 통화를 글 판정으로 잰다.
    assert.deepEqual(texts.cases.map((c) => c.tag), ['sms·create', 'kakao·change', 'sms·none', 'call·cancel']);
    const call = texts.cases.find((c) => c.channel === 'call')!;
    assert.deepEqual(call.expect, { actions: [{ kind: 'booking_cancel', target: { date: '2026-12-12', time: '11:00' } }] });
    assert.equal(calls.calls.length, 1);
    assert.deepEqual(calls.calls[0]!.transcript, ['원장: 네 합성 매장입니다.', '손님: 내일 예약 취소할게요.']);
    assert.deepEqual(calls.calls[0]!.expect, [{ kind: 'booking_cancel', target: { date: '2026-12-12', time: '11:00' } }]);
  });

  it('사례마다 받은 시각이 지금이고, 같은 사람의 앞 연락(보낸 답 포함)이 맥락이다', () => {
    const { texts } = buildSuites(readLog(parseCsv(CSV)).rows, []);
    const change = texts.cases.find((c) => c.tag === 'kakao·change')!;
    assert.equal(change.now, '2026-12-11T09:00:00+09:00');
    assert.deepEqual(change.thread?.map((t) => t.from), ['customer', 'owner']);
    assert.deepEqual(change.expect, { actions: [{ kind: 'booking_change', date: '2026-12-12', time: '15:00' }] });
    assert.equal(change.knownCustomer, true);
    const bundle = caseBundle(texts, change);
    assert.equal(bundle.current.occurredAt.toISOString(), '2026-12-11T00:00:00.000Z');
    assert.deepEqual(texts.cases.find((c) => c.tag === 'sms·none')!.expect, { actions: [] });
  });

  it('예약 시트가 있으면 그 시각의 예정 예약을 넣고 변경·취소의 대상(refersTo)을 정답에 적는다', () => {
    const log = readLog(parseCsv([
      '받은 시각,채널,받음/보냄,본문,가명 ID,대화 묶음 ID,명단 손님,실제로 생긴 일,예약 날짜,예약 시각,원래 예약 날짜,원래 예약 시각',
      '2026-12-11 09:00,통화,받음,"원장: 네",P001,T1,예,,,,,',
      '2026-12-11 09:30,문자,받음,"아까 말한 거 4시로요",P009,T1,예,변경,2026-12-12,16:00,2026-12-12,14:00',
      '2026-12-11 10:00,문자,받음,"다음 주 예약 바꿀게요",P002,,예,변경,2026-12-15,11:00,,',
    ].join('\n'))).rows;
    const { appointments } = readAppointments(parseCsv([
      '가명 ID,예약 날짜,예약 시각,메뉴,상태,예약 만든 시각,취소된 시각',
      'P009,2026-12-12,14:00,수분관리,예정,2026-12-01 10:00,',
      'P009,2026-12-20,10:00,윤곽관리,예정,2026-12-11 12:00,',
      'P009,2026-12-13,10:00,윤곽관리,취소,2026-12-01 10:00,2026-12-10 10:00',
    ].join('\n')));
    const { texts } = buildSuites(log, [], appointments);
    const [linked, noAppt] = texts.cases;
    // 대화 묶음 ID로 다른 가명 ID의 통화도 맥락에 들어간다(X13).
    assert.equal(linked!.thread?.[0]?.channel, 'call');
    // 통화는 요약 칸으로 — 평가 요청에도 실린다(#362).
    assert.deepEqual([linked!.thread?.[0]?.text, linked!.thread?.[0]?.summary], [undefined, '원장: 네']);
    assert.equal(caseBundle(texts, linked!).thread[0]!.summary, '원장: 네');
    // 그 시각에 있던 예약만(나중에 만든 예약·이미 취소된 예약은 빠짐).
    assert.deepEqual(linked!.appointments, [{ key: 'b1', startAt: '2026-12-12T14:00', menuName: '수분관리' }]);
    assert.deepEqual(linked!.expect.actions, [{ kind: 'booking_change', date: '2026-12-12', time: '16:00', target: { date: '2026-12-12', time: '14:00' }, refersTo: 'b1' }]);
    // 기존 예약이 없으면 refersTo: null — 서버는 신규 카드로 보낸다(B09).
    assert.equal(noAppt!.appointments, undefined);
    assert.equal(noAppt!.expect.actions[0]!.refersTo, null);
  });

  it('필요한 칸이 없으면 멈춘다', () => {
    assert.throws(() => readLog([['채널', '본문']]), /받은|at/);
  });

  it('실행: 저장소 밖 파일만 읽고, 화면에는 건수만 찍는다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-log-'));
    writeFileSync(join(dir, 'log.csv'), CSV);
    const out = execFileSync(process.execPath, [new URL('../eval/from-log.ts', import.meta.url).pathname, '--file', join(dir, 'log.csv'), '--out', join(dir, 'out')], { encoding: 'utf8' });
    assert.match(out, /글 사례 4 · 통화 사례 1/);
    assert.doesNotMatch(out, /수분관리|바꿀/);
    const written = JSON.parse(readFileSync(join(dir, 'out', 'log-texts.json'), 'utf8')) as { cases: unknown[] };
    assert.equal(written.cases.length, 4);
    // 결과 폴더가 저장소 안이면 쓰지 않는다.
    assert.throws(() => execFileSync(process.execPath, [new URL('../eval/from-log.ts', import.meta.url).pathname, '--file', join(dir, 'log.csv'), '--out', new URL('../eval/tmp-out', import.meta.url).pathname], { stdio: 'pipe' }));
    // 저장소 밖 링크가 저장소 안을 가리켜도 막는다 — 파일도 빈 폴더도 남기지 않는다.
    const inRepo = new URL('../eval', import.meta.url).pathname;
    symlinkSync(inRepo, join(dir, 'link'));
    for (const out of [join(dir, 'link'), join(dir, 'link', 'sub')]) {
      assert.throws(() => execFileSync(process.execPath, [new URL('../eval/from-log.ts', import.meta.url).pathname, '--file', join(dir, 'log.csv'), '--out', out], { stdio: 'pipe' }));
    }
    assert.equal(existsSync(join(inRepo, 'log-texts.json')), false);
    assert.equal(existsSync(join(inRepo, 'sub')), false);
  });

  it('받음/보냄 칸이 없으면 멈추고, 값을 모르는 줄은 손님 사례로 짐작하지 않는다', () => {
    assert.throws(() => readLog(parseCsv('받은 시각,채널,본문,가명 ID,실제로 생긴 일\n2026-12-10 10:00,문자,안녕,P1,문의')), /direction/);
    const { rows, skipped } = readLog(parseCsv('받은 시각,채널,받음/보냄,본문,가명 ID,실제로 생긴 일\n2026-12-10 10:00,문자,?,안녕,P1,문의\n2026-12-10 10:01,문자,수신,안녕,P1,문의'));
    assert.deepEqual(skipped, [2]);
    assert.equal(rows[0]!.from, 'customer');
  });
});
