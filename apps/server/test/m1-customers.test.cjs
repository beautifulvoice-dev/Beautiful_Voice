// BEA-172 고객 API — 실제 PostgreSQL + Nest 앱으로 계약 #42를 확인한다.
// 수용 기준: 이름만으로 등록 / 동명이인 여러 명, 같은 매장 같은 번호는 409(rev.3.1 AC-MS-09) / 고치고, 이름이나 전화로 찾는다 /
// 두 곳에서 같은 고객을 고치면 뒤의 저장이 거부된다.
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
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = 'cf'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  // 매장을 만들면 설정은 crm.shop의 칸이다(045).
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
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
    for (const table of ['idempotency_key', 'customer_notes', 'customer', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);

async function call(method, path, { cookie = ownerA, bearer, body, key = randomUUID() } = {}) {
  const headers = { Cookie: cookie };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') };
}
const C = '/api/customers';
const add = async (body) => (await call('POST', C, { body })).body;

test('고객 주소는 쿠키·Bearer로 매장을 확인하고, 웹 쿠키로 쓴 키를 같은 매장의 앱 Bearer로 재생한다', async () => {
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const body = { name: '세션 주소 합성 고객' };
  const key = randomUUID();
  const original = await call('POST', C, { body, key });
  assert.equal(original.status, 201);
  const replay = await call('POST', C, { body, key, bearer, cookie: '' });
  assert.equal(replay.replayed, 'true');
  assert.deepEqual(replay.body, original.body);
  const path = `/api/customers/${original.body.id}`;
  assert.deepEqual((await call('GET', path)).body, original.body);
  assert.equal((await call('GET', path, { cookie: ownerB })).status, 404);
  assert.equal((await call('GET', path, { cookie: '' })).status, 401);
});

test('이름만으로 등록된다, 잘못된 값은 칸별로 422', async () => {
  const only = await call('POST', C, { body: { name: '  합성  고객 ' } });
  assert.equal(only.status, 201);
  assert.deepEqual(
    { ...only.body, id: undefined, createdAt: undefined, updatedAt: undefined },
    { id: undefined, createdAt: undefined, updatedAt: undefined, version: 1, name: '합성 고객', phone: null, memo: null,
      birthdate: null, address: null, neighborhood: null, active: true, deactivatedAt: null, smsOptOut: false, phoneKind: null });
  const full = await call('POST', C, { body: { name: '합성 전체', phone: '010-0000-0009', memo: ' 메모\n둘째 줄 ', birthdate: '1990-02-28', address: '합성시' } });
  assert.deepEqual([full.body.phone, full.body.memo, full.body.birthdate], ['01000000009', '메모\n둘째 줄', '1990-02-28']);

  const bad = await call('POST', C, { body: { name: ' ', phone: '1234', birthdate: '1990-02-30', memo: 3 } });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.details.fields.map((f) => f.field + ':' + f.code).sort(),
    ['birthdate:BIRTHDATE_INVALID', 'memo:INVALID_TYPE', 'name:NAME_REQUIRED', 'phone:PHONE_INVALID_FORMAT']);
  assert.equal(JSON.stringify(bad.body).includes('1234'), false, '오류에 입력값(개인정보)을 되돌려 보내지 않는다');
});

// rev.3.1 §4.1(AC-MS-09): 같은 이름은 여러 명 가능, 같은 매장 같은 번호는 한 명(016). 번호 중복 409 응답은 S2 서버 PR에서.
test('이름이 같은 고객도 여러 명 둘 수 있고, 동명이인 확인은 비활성 고객도 후보로 보여 준다', async () => {
  const first = await add({ name: '동명 합성', phone: '01000000001' });
  const second = await add({ name: '동명 합성', phone: '01000000091' });
  assert.notEqual(first.id, second.id, 'AC-MS-09 동명이인 허용');
  const third = await add({ name: '동명합성', phone: '01000000002' });
  await admin.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [third.id]);

  const check = await call('POST', `${C}/same-name-check`, { body: { name: '동명  합성', phone: '010-0000-0001' }, key: null });
  assert.equal(check.status, 200);
  assert.equal(check.body.needsReview, true);
  assert.deepEqual(check.body.candidates.map((c) => [c.customerId, c.hint, c.active]), [
    [first.id, 'same_phone', true], [second.id, 'different_phone', true], [third.id, 'different_phone', false],
  ]);
  const self = await call('POST', `${C}/same-name-check`, { body: { name: '동명 합성', phone: null, excludeId: first.id }, key: null });
  assert.ok(!self.body.candidates.some((c) => c.customerId === first.id), '수정 중인 자신은 빠진다');
  assert.deepEqual((await call('POST', `${C}/same-name-check`, { body: { name: '없는 이름' }, key: null })).body, { needsReview: false, candidates: [] });
});

test('검색: 이름은 띄어쓰기·대소문자 무시 부분 일치, 전화는 뒷자리 4자리 이상(M6-R11), 비활성은 기본 제외', async () => {
  const kim = await add({ name: '검색 김민지', phone: '01055550123' });
  const lee = await add({ name: 'Search Lee', phone: '0212345678' });
  const pct = await add({ name: '검색 100%할인' });
  const names = async (q, extra = '') => (await call('GET', `${C}?q=${encodeURIComponent(q)}&limit=100${extra}`)).body.items.map((c) => c.id);
  assert.deepEqual(await names('김 민지'), [kim.id]);
  assert.deepEqual(await names('searchlee'), [lee.id]);
  assert.deepEqual(await names('0123'), [kim.id]);
  assert.deepEqual(await names('5-0123'), [kim.id], '하이픈이 섞여도 숫자로');
  assert.deepEqual(await names('5550'), [], '가운데 숫자는 찾지 않는다');
  assert.deepEqual(await names('55'), [], '2자리 숫자는 전화로 찾지 않는다');
  assert.deepEqual(await names('%할인'), [pct.id], '%는 글자로(아무 글자가 아님)');
  assert.deepEqual(await names('검색%'), [], '%가 와일드카드면 "검색…" 둘이 다 걸린다');
  await admin.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [lee.id]);
  assert.deepEqual(await names('searchlee'), []);
  assert.deepEqual(await names('searchlee', '&includeInactive=true'), [lee.id]);
});

test('active 거르기: false면 비활성만, true면 활성만(includeInactive보다 앞선다), 다른 값은 400, 다른 매장 고객은 없다', async () => {
  const on = await add({ name: '상태거르기 활성' });
  const off = await add({ name: '상태거르기 비활성' });
  await admin.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [off.id]);
  const ids = async (extra, cookie) => (await call('GET', `${C}?q=${encodeURIComponent('상태거르기')}&limit=100${extra}`, { cookie })).body.items.map((c) => c.id);
  assert.deepEqual(await ids('&active=false'), [off.id]);
  assert.deepEqual(await ids('&active=true&includeInactive=true'), [on.id]);
  assert.deepEqual(await ids('&active=false', ownerB), [], 'B 원장의 비활성 목록에는 A 고객이 없다');
  const bad = await call('GET', `${C}?active=no`);
  assert.deepEqual([bad.status, bad.body.code], [400, 'INVALID_ACTIVE']);
});

test('목록은 이름순, 커서로 넘겨도 빠짐·중복 없음, 잘못된 커서·limit은 400', async () => {
  const all = (await call('GET', `${C}?limit=100`)).body.items;
  const seen = [];
  let cursor = null;
  do {
    const page = await call('GET', `${C}?limit=2${cursor ? '&cursor=' + cursor : ''}`);
    assert.ok(page.body.items.length <= 2);
    seen.push(...page.body.items.map((c) => c.id));
    cursor = page.body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, all.map((c) => c.id));
  const sorted = [...all].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  assert.deepEqual(all.map((c) => c.id), sorted.map((c) => c.id), '유니코드(가나다) 순');
  assert.equal((await call('GET', `${C}?cursor=***`)).status, 400);
  assert.equal((await call('GET', `${C}?limit=101`)).status, 400);
});

test('수정: 보낸 칸만, 두 곳에서 같은 version으로 고치면 뒤의 저장은 409, 바뀐 게 없으면 version 그대로', async () => {
  const c = await add({ name: '수정 합성', phone: '01000000003', memo: '처음' });
  const one = await call('PATCH', `${C}/${c.id}`, { body: { version: 1, phone: null } });
  assert.equal(one.status, 200);
  assert.deepEqual([one.body.name, one.body.phone, one.body.memo, one.body.version], ['수정 합성', null, '처음', 2]);
  const two = await call('PATCH', `${C}/${c.id}`, { body: { version: 1, memo: '늦게 온 수정' } });
  assert.equal(two.status, 409);
  assert.deepEqual(two.body.details, { currentVersion: 2 });
  assert.equal((await call('GET', `${C}/${c.id}`)).body.memo, '처음', '거부된 수정은 반영되지 않는다');

  const same = await call('PATCH', `${C}/${c.id}`, { body: { version: 2, name: ' 수정  합성 ' } });
  assert.equal(same.body.version, 2, '정규화하면 같은 이름 → 저장 안 함');
  assert.equal((await call('PATCH', `${C}/${c.id}`, { body: { version: 2, name: '' } })).status, 422);
  assert.equal((await call('PATCH', `${C}/${c.id}`, { body: { name: 'x' } })).status, 422, 'version 필수');
  assert.equal((await call('PATCH', `${C}/${randomUUID()}`, { body: { version: 1, name: 'x' } })).status, 404);
});

test('다른 매장 원장은 404, 같은 키 재전송은 한 번만 등록', async () => {
  const c = await add({ name: '격리 합성' });
  assert.equal((await call('GET', `${C}/${c.id}`, { cookie: ownerB })).status, 404);
  assert.deepEqual((await call('GET', `${C}?q=${encodeURIComponent('격리')}`, { cookie: ownerB })).body.items, [], 'B 원장의 목록에는 A 고객이 없다');

  const key = randomUUID();
  const first = await call('POST', C, { body: { name: '재전송 합성' }, key });
  const again = await call('POST', C, { body: { name: '재전송 합성' }, key });
  assert.equal(again.replayed, 'true');
  assert.equal(again.body.id, first.body.id);
  assert.equal((await call('GET', `${C}?q=${encodeURIComponent('재전송')}`)).body.items.length, 1);
});

test('전화 검색은 등록 때와 같은 정규화를 쓴다 — +82·하이픈·전각 숫자로 찾아도 나온다, 부분 번호도 그대로', async () => {
  const c = (await call('POST', C, { body: { name: '국제번호 합성', phone: '+82 10-0000-4321' } })).body;
  assert.equal(c.phone, '01000004321');
  const found = async (q) => (await call('GET', `${C}?q=${encodeURIComponent(q)}&limit=100`)).body.items.map((x) => x.id);
  assert.deepEqual(await found('+82 10-0000-4321'), [c.id], '등록한 그대로 검색');
  assert.deepEqual(await found('+82 (0)10 0000 4321'), [c.id]);
  assert.deepEqual(await found('010-0000-4321'), [c.id]);
  assert.deepEqual(await found('０１０００００４３２１'), [c.id], '전각 숫자');
  assert.deepEqual(await found('4321'), [c.id], '부분 번호');
});

// ── rev.3.1 §4.1 1번호 1고객(BEA-227 ②, 설계 D3·D4·D11) ──
test('같은 매장에 같은 번호(하이픈만 달라도)면 409 PHONE_IN_USE와 기존 고객 id만, 숨김 고객이면 active:false', async () => {
  const kept = await add({ name: '번호 합성', phone: '01000000101' });
  const dup = await call('POST', C, { body: { name: '다른 합성', phone: '010-0000-0101' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'PHONE_IN_USE');
  assert.deepEqual(dup.body.details, { customerId: kept.id, active: true });
  assert.equal(JSON.stringify(dup.body).includes('0101'), false, '오류에 번호·이름을 넣지 않는다');

  const hidden = await add({ name: '숨김 합성', phone: '01000000102' });
  await call('PUT', `${C}/${hidden.id}/active`, { body: { version: 1, active: false } });
  const again = await call('POST', C, { body: { name: '새 합성', phone: '01000000102' } });
  assert.deepEqual([again.status, again.body.details], [409, { customerId: hidden.id, active: false }]);

  assert.equal((await call('POST', C, { cookie: ownerB, body: { name: '타 매장', phone: '01000000101' } })).status, 201, '다른 매장은 상관없음');
  assert.equal((await call('POST', C, { body: { name: '번호 없음 1' } })).status, 201);
  assert.equal((await call('POST', C, { body: { name: '번호 없음 2' } })).status, 201, '번호 없는 고객은 여러 명');
});

test('수정: 다른 고객 번호로 바꾸면 409, 내 번호 그대로·번호 비우기·새 번호는 저장', async () => {
  const one = await add({ name: '수정번호 합성1', phone: '01000000111' });
  const two = await add({ name: '수정번호 합성2', phone: '01000000112' });
  const taken = await call('PATCH', `${C}/${two.id}`, { body: { version: 1, phone: '01000000111' } });
  assert.deepEqual([taken.status, taken.body.code, taken.body.details], [409, 'PHONE_IN_USE', { customerId: one.id, active: true }]);
  assert.equal((await call('GET', `${C}/${two.id}`)).body.phone, '01000000112', '거부된 수정은 반영되지 않는다');

  const same = await call('PATCH', `${C}/${one.id}`, { body: { version: 1, phone: '010-0000-0111', name: '수정번호 합성1-1' } });
  assert.deepEqual([same.status, same.body.version], [200, 2], '자기 번호는 걸리지 않는다');
  const cleared = await call('PATCH', `${C}/${two.id}`, { body: { version: 1, phone: null } });
  assert.deepEqual([cleared.status, cleared.body.phone], [200, null]);
  const moved = await call('PATCH', `${C}/${one.id}`, { body: { version: 2, phone: '01000000112' } });
  assert.deepEqual([moved.status, moved.body.phone], [200, '01000000112'], '비워진 번호는 다른 고객이 쓸 수 있다');
});

test('두 기기에서 같은 번호로 동시에 등록하면 한 명만 저장되고, 나머지도 기존 고객 id를 받는다', async () => {
  const results = await Promise.all([1, 2, 3].map((n) => call('POST', C, { body: { name: `동시 합성 ${n}`, phone: '01000000121' } })));
  const created = results.filter((r) => r.status === 201);
  const refused = results.filter((r) => r.status === 409);
  assert.deepEqual([created.length, refused.length], [1, 2]);
  for (const r of refused) assert.deepEqual(r.body.details, { customerId: created[0].body.id, active: true });
});

test('새 칸: 동네 저장·수정, 수신 거부 기본 false, 번호 종류는 서버가 계산', async () => {
  const c = await add({ name: '동네 합성', phone: '0212345601', neighborhood: '  합성동 ' });
  assert.deepEqual([c.neighborhood, c.smsOptOut, c.phoneKind], ['합성동', false, 'landline']);
  const moved = await call('PATCH', `${C}/${c.id}`, { body: { version: 1, neighborhood: '가상동', phone: '01000000131' } });
  assert.deepEqual([moved.body.neighborhood, moved.body.phoneKind], ['가상동', 'mobile']);
  const listed = (await call('GET', `${C}?q=${encodeURIComponent('동네 합성')}`)).body.items[0];
  assert.deepEqual([listed.neighborhood, listed.phoneKind, listed.smsOptOut], ['가상동', 'mobile', false], '목록에도 같은 칸');
  assert.equal((await call('POST', C, { body: { name: '동네 오류', neighborhood: 3 } })).status, 422);
});

// ── rev.3.1 §4.1 누적 기록(BEA-227 ③, 설계 D2·D8) ──
test('기록 추가: 내용은 앞뒤 공백만 정리, 출처 web_manual, 고객 version은 그대로, 같은 키 재전송은 한 번만', async () => {
  const c = await add({ name: '기록 합성' });
  const key = randomUUID();
  const note = await call('POST', `${C}/${c.id}/notes`, { body: { content: '  민감성 피부\n재방문 희망 ' }, key });
  assert.equal(note.status, 201);
  assert.deepEqual({ ...note.body, id: undefined, createdAt: undefined },
    { id: undefined, createdAt: undefined, content: '민감성 피부\n재방문 희망' });
  const { rows: [saved] } = await admin.query('SELECT created_source FROM crm.customer_notes WHERE id = $1', [note.body.id]);
  assert.equal(saved.created_source, 'web_manual', '출처는 DB에만 있고 응답에는 없다(M12-R8)');
  const again = await call('POST', `${C}/${c.id}/notes`, { body: { content: '  민감성 피부\n재방문 희망 ' }, key });
  assert.deepEqual([again.replayed, again.body.id], ['true', note.body.id]);
  assert.equal((await call('GET', `${C}/${c.id}`)).body.version, 1, '기록은 고객 정보 수정이 아니다');

  const blank = await call('POST', `${C}/${c.id}/notes`, { body: { content: '  ' } });
  assert.deepEqual([blank.status, blank.body.details.fields], [422, [{ field: 'content', code: 'CONTENT_REQUIRED' }]]);
  assert.equal((await call('POST', `${C}/${c.id}/notes`, { body: { content: 3 } })).status, 422);
});

test('기록 목록: 최신순, 커서로 넘겨도 빠짐·중복 없음, 숨김 고객도 기록을 쓰고 읽는다', async () => {
  const c = await add({ name: '목록기록 합성' });
  for (const n of [1, 2, 3, 4, 5]) await call('POST', `${C}/${c.id}/notes`, { body: { content: `기록 ${n}` } });
  const seen = [];
  let cursor = null;
  do {
    const page = await call('GET', `${C}/${c.id}/notes?limit=2${cursor ? '&cursor=' + cursor : ''}`);
    assert.equal(page.status, 200);
    seen.push(...page.body.items.map((x) => x.content));
    cursor = page.body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ['기록 5', '기록 4', '기록 3', '기록 2', '기록 1']);
  assert.equal((await call('GET', `${C}/${c.id}/notes?cursor=bad!`)).status, 400);

  await call('PUT', `${C}/${c.id}/active`, { body: { version: 1, active: false } });
  assert.equal((await call('POST', `${C}/${c.id}/notes`, { body: { content: '숨긴 뒤 기록' } })).status, 201);
});

test('기록: 다른 매장·없는 고객은 404', async () => {
  const c = await add({ name: '격리기록 합성' });
  await call('POST', `${C}/${c.id}/notes`, { body: { content: '내 매장 기록' } });
  const B = `${C}/${c.id}/notes`;
  assert.equal((await call('GET', B, { cookie: ownerB })).status, 404);
  assert.equal((await call('POST', B, { cookie: ownerB, body: { content: '남의 고객' } })).status, 404);
  assert.equal((await call('GET', `${C}/${randomUUID()}/notes`)).status, 404);
  assert.equal((await call('POST', `${C}/not-a-uuid/notes`, { body: { content: 'x' } })).status, 404);
});

test('등록 때 firstNote는 같은 저장에서 첫 기록 1건, 비었으면 기록 없음, 같은 번호로 거부되면 기록도 없음', async () => {
  const c = await add({ name: '첫기록 합성', phone: '01000000141', firstNote: ' 첫 방문 ' });
  const notes = (await call('GET', `${C}/${c.id}/notes`)).body.items;
  assert.deepEqual(notes.map((n) => [n.content, Object.keys(n).sort()]), [['첫 방문', ['content', 'createdAt', 'id']]]);
  const { rows: firstSaved } = await admin.query('SELECT created_source FROM crm.customer_notes WHERE customer_id = $1', [c.id]);
  assert.deepEqual(firstSaved, [{ created_source: 'web_manual' }]);
  const none = await add({ name: '첫기록 없음', firstNote: '   ' });
  assert.deepEqual((await call('GET', `${C}/${none.id}/notes`)).body.items, []);
  const refused = await call('POST', C, { body: { name: '첫기록 중복', phone: '01000000141', firstNote: '남으면 안 됨' } });
  assert.equal(refused.status, 409);
  const { rows } = await admin.query("SELECT count(*)::int AS n FROM crm.customer_notes WHERE content = '남으면 안 됨'");
  assert.equal(rows[0].n, 0, '등록이 거부되면 첫 기록도 남지 않는다');
  assert.equal((await call('POST', C, { body: { name: '첫기록 타입', firstNote: 3 } })).status, 422);
});

// M12-F3 출처(설계 22 D8): 손 입력 출처는 서버가 인증 종류로 정한다(쿠키 = web_manual, 앱 Bearer = app_manual).
// 고객·기록은 모르는 칸을 무시하므로 본문의 source는 저장되지 않는다.
const sourcesOf = async (customerId) => {
  const { rows: [customer] } = await admin.query('SELECT created_source FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopA, customerId]);
  const { rows: notes } = await admin.query(
    'SELECT created_source FROM crm.customer_notes WHERE shop_id = $1 AND customer_id = $2 ORDER BY created_at, id', [shopA, customerId]);
  return [customer.created_source, ...notes.map((n) => n.created_source)];
};

test('출처: 고객 등록과 첫 기록은 같은 출처 — 쿠키 web_manual, Bearer app_manual, 옛 주소 web_manual, 본문 source는 무시', async () => {
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const web = await call('POST', '/api/customers', { body: { name: '출처 웹 합성', firstNote: '합성 첫 기록', source: 'sms' } });
  const viaApp = await call('POST', '/api/customers', { body: { name: '출처 앱 합성', firstNote: '합성 첫 기록' }, bearer, cookie: '' });
  const legacy = await call('POST', C, { body: { name: '출처 옛 주소 합성', firstNote: '합성 첫 기록' } });
  assert.deepEqual([web.status, viaApp.status, legacy.status], [201, 201, 201]);
  assert.deepEqual(await sourcesOf(web.body.id), ['web_manual', 'web_manual']);
  assert.deepEqual(await sourcesOf(viaApp.body.id), ['app_manual', 'app_manual']);
  assert.deepEqual(await sourcesOf(legacy.body.id), ['web_manual', 'web_manual']);
});

test('출처: 기록 추가 — 쿠키 web_manual, Bearer app_manual, 옛 주소 web_manual', async () => {
  const bearer = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
  const { id } = await add({ name: '출처 기록 합성' });
  const notes = `/api/customers/${id}/notes`;
  assert.equal((await call('POST', notes, { body: { content: '합성 웹 기록', source: 'sms' } })).status, 201);
  assert.equal((await call('POST', notes, { body: { content: '합성 앱 기록' }, bearer, cookie: '' })).status, 201);
  assert.equal((await call('POST', `${C}/${id}/notes`, { body: { content: '합성 옛 주소 기록' } })).status, 201);
  assert.deepEqual(await sourcesOf(id), ['web_manual', 'web_manual', 'app_manual', 'web_manual']);
});
