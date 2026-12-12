// 종이 장부 판독 계산 규칙(v2.6.2 웹 W10): AI는 옮겨 적기만, 잔액·남은 횟수는 코드가 계산한다. 합성 데이터만(절대 규칙 8).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { passRemaining, prepaidBalance, readMoney, toLedgerRows } = require('../dist/ledger-import/ledger-rules.js');

test('손글씨 금액을 원으로 읽고, 다른 글자가 섞이면 추측하지 않는다', () => {
  for (const [text, won] of [['70,000', 70000], ['70 000', 70000], ['70.000', 70000], ['7만', 70000], ['3만5천', 35000], ['1,000,000원', 1000000]]) {
    assert.equal(readMoney(text), won, text);
  }
  for (const text of ['50,00?', '90,000 100.000', '']) assert.equal(readMoney(text), null, text);
});

test('횟수 읽는 법 4가지: 남은 횟수는 코드가 계산하고, 모르거나 넘치면 비운다', () => {
  const pass = { total: 10, mark: 3 };
  assert.equal(passRemaining(pass, 'strokes_used'), 7);
  assert.equal(passRemaining(pass, 'paren_used'), 7);
  assert.equal(passRemaining(pass, 'paren_remaining'), 3);
  assert.equal(passRemaining(pass, 'strike_last_remaining'), 3);
  assert.equal(passRemaining({ total: null, mark: 3 }, 'paren_used'), null, '전체 횟수를 모르면 쓴 횟수로 계산할 수 없다');
  assert.equal(passRemaining({ total: 5, mark: 8 }, 'strokes_used'), null, '쓴 횟수가 전체보다 많으면 잘못 읽은 것');
  assert.equal(passRemaining({ total: 10, mark: null }, 'paren_remaining'), null);
  assert.equal(passRemaining({ total: 5, mark: 8 }, 'paren_remaining'), null, '남은 횟수도 전체보다 많으면 잘못 읽은 것');
  assert.equal(passRemaining({ total: null, mark: 4 }, 'strike_last_remaining'), 4, '남은 횟수 방식은 전체를 몰라도 된다');
});

test('잔액 = 마지막 적힌 잔액 − 그 뒤 방문(〃는 윗줄, 취소선·현장 결제는 빼지 않음). 계산했으면 노랑', () => {
  const customer = {
    visits: [
      { line: 1, amount: '70,000' }, { line: 2, amount: '〃' },
      { line: 3, amount: '50,000' }, { line: 4, amount: '50,000', struck: true }, { line: 5, amount: '30,000', payment: '카드' },
    ],
    memos: [{ fromLine: 2, toLine: 2, text: '잔액 200,000' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: 150000, sure: false });
});

test('마지막 적힌 잔액 뒤에 방문이 없고 장부 안 검산이 맞으면 그대로 믿는다', () => {
  const customer = {
    visits: [{ line: 1, amount: '70,000' }, { line: 2, amount: '30,000' }],
    memos: [{ fromLine: 1, toLine: 1, text: '500,000 입금 430,000' }, { fromLine: 2, toLine: 2, text: '잔액: 400,000' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: 400000, sure: true });
});

test('장부 안 손계산이 안 맞으면 값은 채우되 노랑', () => {
  const customer = {
    visits: [{ line: 1, amount: '10,000' }, { line: 2, amount: '10,000' }],
    memos: [{ fromLine: 1, toLine: 1, text: '잔액 100,000' }, { fromLine: 2, toLine: 2, text: '잔액 50,000' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: 50000, sure: false });
});

test('계산이 음수면 마지막 적힌 잔액을 넣고 노랑', () => {
  const customer = { visits: [{ line: 2, amount: '90,000' }], memos: [{ fromLine: 1, toLine: 1, text: '잔액 30,000' }] };
  assert.deepEqual(prepaidBalance(customer), { value: 30000, sure: false });
});

test('표 줄: 번호 정규화, 번호가 있으면 횟수권마다 같은 이름·번호의 줄, 읽기 어려운 칸은 unsure', () => {
  const rows = toLedgerRows({
    box: { x: 0.1, y: 0.2, w: 0.8, h: 0.3 }, name: ' 김하늘 ', phone: '010-0000-0001',
    visits: [{ line: 1, date: '3/2', menu: '등관리', amount: '70,000' }],
    passes: [{ name: '윤곽 10회권', total: 10, mark: 4 }, { name: '등관리', total: 5, mark: 5 }, { name: '팩', total: 3, mark: 1, sure: false }],
    note: '민감성 피부', unsure: ['name', 'nonsense'],
  }, 2, 'paren_used');
  const base = { photoIndex: 2, box: { x: 0.1, y: 0.2, w: 0.8, h: 0.3 }, name: '김하늘', phone: '01000000001' };
  assert.deepEqual(rows, [
    { ...base, prepaidBalance: null, passName: '윤곽 10회권', passRemaining: 6,
      memo: '민감성 피부 / 종이 장부: 3/2 등관리 70,000', unsure: ['name'] },
    { ...base, prepaidBalance: null, passName: '팩', passRemaining: 2, memo: null, unsure: ['name', 'passName', 'passRemaining'] },
  ]);
});

test('번호가 없으면 첫 횟수권만 칸에, 나머지는 기록사항에 적고 노랑', () => {
  const rows = toLedgerRows({ name: '박구름', passes: [{ name: '윤곽', total: 10, mark: 3 }, { name: '팩', total: 3, mark: 1 }] },
    0, 'paren_remaining');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].passName, '윤곽');
  assert.equal(rows[0].memo, '다른 횟수권: 팩 1회');
  assert.ok(rows[0].unsure.includes('passName'));
});

test('번호 형식이 아니면 읽은 그대로 두고 노랑, 위치가 0~1 밖이면 null', () => {
  const [row] = toLedgerRows({ name: '이바다', phone: '010-12', box: { x: 2, y: 0, w: 1, h: 1 } }, 0, 'paren_remaining');
  assert.equal(row.phone, '010-12');
  assert.equal(row.box, null);
  assert.deepEqual(row.unsure, ['phone']);
});

test('마지막 방문 뒤에 적힌 입금도 잔액에 넣는다(노랑)', () => {
  const customer = {
    visits: [{ line: 1, amount: '10,000' }],
    memos: [{ fromLine: 1, toLine: 1, text: '잔액 90,000' }, { fromLine: 2, toLine: 2, text: '50,000 입금' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: 140000, sure: false });
  assert.deepEqual(prepaidBalance({ memos: [{ fromLine: 1, toLine: 1, text: '입금 50,000' }] }), { value: 50000, sure: false });
});

test('적힌 잔액 사이에 금액을 못 읽은 방문이 있으면 검산할 수 없어 노랑', () => {
  const customer = {
    visits: [{ line: 1, amount: '10,000' }, { line: 2, amount: '?' }, { line: 3, amount: '10,000' }],
    memos: [{ fromLine: 1, toLine: 1, text: '잔액 100,000' }, { fromLine: 3, toLine: 3, text: '잔액 900,000' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: 900000, sure: false });
});

test('적힌 잔액 없이 입금 메모만 있으면 0부터 그 뒤 방문을 빼고, 음수면 비운다(노랑)', () => {
  const customer = {
    memos: [{ fromLine: 1, toLine: 1, text: '입금 50,000' }],
    visits: [{ line: 2, amount: '70,000' }],
  };
  assert.deepEqual(prepaidBalance(customer), { value: null, sure: false });
});
