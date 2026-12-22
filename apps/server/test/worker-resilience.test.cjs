// 작업자가 서로 막지 않는지, 실패 원인이 개인정보 없이 남는지. DB·모델은 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JUDGE_SHOP_CONCURRENCY, JudgeScheduler } = require('../dist/agent/judge-scheduler.js');
const { errorCause } = require('../dist/common/error-cause.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(shops) {
  const client = { query: async (sql) => ({ rows: /SELECT shop_id/.test(sql) ? shops.map((shop_id) => ({ shop_id })) : [], rowCount: 0 }) };
  const scheduler = new JudgeScheduler({ withSystem: async (fn) => fn(client), withShop: async (_, fn) => fn(client) });
  const naver = [];
  const started = [];
  const finish = new Map();
  scheduler.naver = { runShop: async (shop) => { naver.push(shop); } };
  scheduler.worker = { runShop: (shop) => { started.push(shop); return new Promise((resolve, reject) => finish.set(shop, { resolve, reject })); } };
  return { scheduler, naver, started, finish };
}

test('모델 답이 안 와도 차례는 끝나고, 다음 차례의 네이버 처리와 다른 매장 판정이 돈다', async () => {
  const shops = ['a'];
  const { scheduler, naver, started, finish } = setup(shops);
  await scheduler.tick();
  assert.deepEqual(started, ['a']);
  shops.push('b');
  await scheduler.tick();
  assert.deepEqual(naver, ['a', 'a', 'b'], '판정이 멈춰 있어도 네이버는 매 차례 돈다');
  assert.deepEqual(started, ['a', 'b'], '같은 매장 판정은 겹치지 않는다');
  finish.get('a').resolve();
  await settle();
  await scheduler.tick();
  assert.deepEqual(started, ['a', 'b', 'a'], '끝난 매장은 다음 차례에 다시');
});

test('동시에 판정하는 매장 수를 지키고, 오래 기다린 매장부터 시작한다', async () => {
  const shops = ['a', 'b', 'c', 'd'];
  const { scheduler, started, finish } = setup(shops);
  await scheduler.tick();
  assert.equal(started.length, JUDGE_SHOP_CONCURRENCY);
  finish.get('a').resolve();
  await settle();
  await scheduler.tick();
  assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'a가 다시 할 일이 있어도 기다린 d가 먼저');
});

test('판정이 실패하면 원인을 남기고 자리를 돌려준다. 받아쓰기가 실패해도 판정은 한다', async (t) => {
  const { scheduler, started, finish } = setup(['a']);
  const logged = t.mock.method(scheduler.logger, 'error', () => {});
  scheduler.transcriber = { runShop: async () => { throw new TypeError('합성 비밀 문구'); } };
  await scheduler.tick();
  await settle();
  assert.deepEqual(started, ['a']);
  finish.get('a').reject(Object.assign(new Error('합성 비밀 문구'), { code: '57014' }));
  await settle();
  const lines = logged.mock.calls.map((call) => call.arguments[0]);
  assert.match(lines[0], /shop a: TypeError/);
  assert.match(lines[1], /shop a: Error code=57014/);
  assert.ok(lines.every((line) => !line.includes('비밀')));
  await scheduler.tick();
  assert.deepEqual(started, ['a', 'a']);
});

test('errorCause는 이름·코드·제약·위치·감싼 원인만 남기고 문구는 버린다', () => {
  const error = Object.assign(new Error('010-0000-1234 테스트-손님\n    at /apps/server/dist/테스트-손님.js:1:1'), {
    code: '23505', constraint: 'customer_phone_key', detail: 'Key (phone)=(01000001234) already exists.',
    cause: Object.assign(new Error('비밀'), { code: 'ECONNREFUSED' }),
  });
  error.stack = `Error: 010-0000-1234\n    at run (/repo/apps/server/dist/common/x.js:10:5)\n    at q (/repo/node_modules/pg/lib/client.js:1:1)`;
  assert.equal(errorCause(error), 'Error code=23505 constraint=customer_phone_key cause=(Error code=ECONNREFUSED) at common/x.js:10');
  assert.equal(errorCause(Object.assign(new Error('x'), { code: '손님 이름', stack: '' })), 'Error');
  assert.equal(errorCause('손님 글'), 'string');
});
