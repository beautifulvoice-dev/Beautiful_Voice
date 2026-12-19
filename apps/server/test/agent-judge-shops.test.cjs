// 판정 매장 범위(D-175): ZDR 확인 전에는 합성 매장만 판정한다. 켤 때 매장을 안 정하면 시작하지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JudgeScheduler, judgeShopsFromEnv } = require('../dist/agent/judge-scheduler.js');

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000B';

test('매장 목록을 읽는다 — 공백·대소문자는 정리한다', () => {
  assert.deepEqual([...judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: ` ${A}, ${B} ,` })], [A, B.toLowerCase()]);
});

test('모든 매장은 BV_AGENT_JUDGE_ALL_SHOPS=true일 때만(null)', () => {
  assert.equal(judgeShopsFromEnv({ BV_AGENT_JUDGE_ALL_SHOPS: 'true', BV_AGENT_JUDGE_SHOP_IDS: A }), null);
});

test('목록이 없거나 UUID가 아니면 던진다 — 실수로 실제 매장 글을 보내지 않게', () => {
  assert.throws(() => judgeShopsFromEnv({}), /BV_AGENT_JUDGE_SHOP_IDS/);
  assert.throws(() => judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: ' , ' }), /D-175/);
  assert.throws(() => judgeShopsFromEnv({ BV_AGENT_JUDGE_SHOP_IDS: `${A},shop-1` }), /D-175/);
  assert.throws(() => judgeShopsFromEnv({ BV_AGENT_JUDGE_ALL_SHOPS: 'yes' }), /D-175/);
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
