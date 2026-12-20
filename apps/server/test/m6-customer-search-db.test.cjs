// 고객 검색(정본 M6-R11, ST-M6-20) — 실제 PostgreSQL + Nest 앱.
// 이름 일부 · 초성(자음만 친 검색어) · 번호 뒷자리 4자리 이상 · 동네, 순위는 이름 → 초성 → 번호 → 동네, 같은 순위는 이름순.
// 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { CustomerController } = require('../dist/customers/customer.controller.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerNoteService } = require('../dist/customers/customer-notes.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'a7'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
let app;
let base;
const ids = {};

async function seed(shopId, key, name, phone = null, neighborhood = null) {
  const id = randomUUID();
  await admin.query(
    "INSERT INTO crm.customer (id, shop_id, name, phone, neighborhood, created_source) VALUES ($1, $2, $3, $4, $5, 'web_manual')",
    [id, shopId, name, phone, neighborhood]);
  ids[key] = id;
}

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic Search A'), ($2, 'Synthetic Search B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  await seed(shopA, 'gam', '감경민', '01011112222', '합성동');
  await seed(shopA, 'gamSpace', '감 경 미', '01033334444');
  await seed(shopA, 'kim', '김미', '01055556666', '가상동');
  await seed(shopA, 'num', '합성2222', null);
  await seed(shopA, 'town', '나합성', '01077772222', '합성 마을');
  await seed(shopA, 'eng', 'Synthetic Lee', '0212349999', '테스트동');
  await seed(shopB, 'other', '감경민', '01011112222', '합성동');
  class TestModule {}
  Module({ controllers: [CustomerController], providers: [DatabaseService, CustomerService, CustomerNoteService, CustomerSmsSync] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['customer', 'shop_member']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

async function page(q, { cookie = cookieOf(userA, shopA), cursor, limit = 100 } = {}) {
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  const res = await fetch(`${base}/api/customers?${params}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  return res.json();
}
const keysOf = async (q, opts) => {
  const byId = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
  return (await page(q, opts)).items.map((c) => byId[c.id]);
};

test('초성: 자음만 친 검색어는 이름의 초성에서 부분 일치(띄어쓰기 무시), 섞인 말은 이름 검색', async () => {
  assert.deepEqual(await keysOf('ㄱㄱㅁ'), ['gamSpace', 'gam'], '같은 순위는 이름순(띄어쓰기가 앞)');
  assert.deepEqual(await keysOf('ㄱ ㄱ ㅁ'), ['gamSpace', 'gam'], '검색어 띄어쓰기도 무시');
  assert.deepEqual(await keysOf('ㄱㅁ'), ['gamSpace', 'gam', 'kim'], 'ㄱㅁ은 감경민·감경미·김미 모두의 초성 안에 있다');
  assert.deepEqual(await keysOf('감ㄱ'), [], '음절과 자음이 섞이면 초성 검색이 아니다');
  assert.deepEqual(await keysOf('ㅎㅅ'), ['town', 'num'], '이름 안쪽의 초성도 찾는다(나합성, 합성2222)');
});

test('번호: 숫자 4자리 이상은 뒷자리 일치, 전체 번호는 정규화 일치, 3자리·가운데 숫자는 찾지 않는다', async () => {
  assert.deepEqual(await keysOf('6666'), ['kim']);
  assert.deepEqual(await keysOf('5556666'), ['kim'], '4자리보다 길어도 뒷자리');
  assert.deepEqual(await keysOf('010-5555-6666'), ['kim'], '전체 번호(하이픈)');
  assert.deepEqual(await keysOf('+82 10 5555 6666'), ['kim'], '전체 번호(+82)');
  assert.deepEqual(await keysOf('5555'), [], '가운데 숫자');
  assert.deepEqual(await keysOf('666'), [], '3자리');
  assert.deepEqual(await keysOf('010'), [], '앞자리');
});

test('동네: 띄어쓰기 무시 부분 일치', async () => {
  assert.deepEqual(await keysOf('가상'), ['kim']);
  assert.deepEqual(await keysOf('테스트 동'), ['eng']);
  assert.deepEqual(await keysOf('합성마을'), ['town']);
});

test('순위: 이름 → 번호 뒷자리 → 동네, 같은 순위는 이름순. 여러 갈래로 걸리면 가장 높은 순위 한 번만', async () => {
  // 합성: 이름에 "합성"(나합성, 합성2222) → 1순위, 동네에 "합성"(감경민: 합성동) → 4순위. 나합성은 동네에도 있지만 한 번만.
  assert.deepEqual(await keysOf('합성'), ['town', 'num', 'gam']);
  // 2222: 이름에 2222(num) → 1순위, 뒷자리 2222(gam, town) → 3순위(이름순: 감경민, 나합성).
  assert.deepEqual(await keysOf('2222'), ['num', 'gam', 'town']);
});

test('커서: 한 명씩 넘겨도 순위가 이어진다', async () => {
  const seen = [];
  let cursor;
  for (let i = 0; i < 10; i += 1) {
    const p = await page('합성', { cursor, limit: 1 });
    seen.push(...p.items.map((c) => c.id));
    cursor = p.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, [ids.town, ids.num, ids.gam]);
  assert.equal('rank' in (await page('합성')).items[0], false, '순위는 응답에 없다');
  const r = await fetch(`${base}/api/customers?q=${encodeURIComponent('합성')}&cursor=bad`, { headers: { Cookie: cookieOf(userA, shopA) } });
  assert.equal(r.status, 400);
});

test('검색어가 없으면 이름순 그대로, 다른 매장 고객은 나오지 않는다', async () => {
  const all = await keysOf('');
  const names = (await page('')).items.map((c) => c.name);
  assert.deepEqual(names, [...names].sort(), '이름순(코드 순서, COLLATE "C")');
  assert.ok(!all.includes('other'));
  assert.deepEqual(await keysOf('ㄱㄱㅁ', { cookie: cookieOf(userB, shopB) }), ['other']);
  assert.deepEqual(await keysOf('2222', { cookie: cookieOf(userB, shopB) }), ['other']);
});
