// 판정 매장 범위(D-185): ZDR 확인 대기 없이 기본은 모든 매장. 목록을 주면 그 매장만으로 좁힌다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JudgeScheduler, judgeShopsFromEnv } = require('../dist/agent/judge-scheduler.js');

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000B';

test('매장 목록을 읽는다 — 공백·대소문자는 정리한다', () => {
  assert.deepEqual([...judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: ` ${A}, ${B} ,` })], [A, B.toLowerCase()]);
});

test('목록이 없으면 모든 매장(null) — 실데이터 매장도 판정·받아쓰기 대상(D-185)', () => {
  assert.equal(judgeShopsFromEnv({}), null);
  assert.equal(judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: ' , ' }), null);
  assert.equal(judgeShopsFromEnv({ BV_AGENT_JUDGE_ALL_SHOPS: 'false' }), null);
  assert.equal(judgeShopsFromEnv({ BV_AGENT_JUDGE_ALL_SHOPS: 'true', BV_AGENT_JUDGE_SHOP_IDS: A }), null);
});

test('목록에 UUID가 아닌 값이 있으면 던진다', () => {
  assert.throws(() => judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: `${A},shop-1` }), /D-185/);
});

test('범위가 모든 매장이면 받아쓰기·판정 모두 모든 매장', async () => {
  const shops = [A, B.toLowerCase()];
  const client = { query: async (sql) => ({ rows: /SELECT shop_id/.test(sql) ? shops.map((shop_id) => ({ shop_id })) : [], rowCount: 0 }) };
  const db = { withSystem: async (fn) => fn(client), withShop: async (_shop, fn) => fn(client) };
  const ran = [];
  const scheduler = new JudgeScheduler(db);
  scheduler.worker = { runShop: async (shop) => { ran.push(['judge', shop]); } };
  scheduler.transcriber = { runShop: async (shop) => { ran.push(['transcribe', shop]); } };
  scheduler.judgeShops = judgeShopsFromEnv({});
  await scheduler.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran.filter(([k]) => k === 'judge').map(([, s]) => s).sort(), [...shops].sort());
});

test('받아쓰기·판정 모두 목록 안 매장에서만, 목록 밖은 만료만(#346 리뷰)', async () => {
  const shops = [A, B.toLowerCase()];
  const client = { query: async (sql) => ({ rows: /SELECT shop_id/.test(sql) ? shops.map((shop_id) => ({ shop_id })) : [], rowCount: 0 }) };
  const db = { withSystem: async (fn) => fn(client), withShop: async (shop, fn) => { expired.push(shop); return fn(client); } };
  const expired = [];
  const ran = [];
  const scheduler = new JudgeScheduler(db);
  // 가짜 작업자: 실제 모델·저장소는 부르지 않는다.
  scheduler.worker = { runShop: async (shop) => { ran.push(['judge', shop]); } };
  scheduler.transcriber = { runShop: async (shop) => { ran.push(['transcribe', shop]); } };
  scheduler.judgeShops = judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: A });
  await scheduler.tick();
  assert.deepEqual(expired, shops, '만료는 모든 매장');
  assert.deepEqual(ran, [['transcribe', A], ['judge', A]], '목록 밖 매장은 받아쓰기도 판정도 안 함');
});
