// 판정 매장 범위(D-175): ZDR 확인 전에는 합성 매장만 판정한다. 켤 때 매장을 안 정하면 시작하지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { judgeShopsFromEnv } = require('../dist/agent/judge-scheduler.js');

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
