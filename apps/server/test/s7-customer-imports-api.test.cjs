// S7 CSV 장부 가져오기 API(imports.openapi.yaml, BEA-230 ③) — 미리 보기·가져오기·같은 파일 한 번·매장 격리·본문 한도. 합성 데이터만.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { useImportBodyLimit } = require('../dist/common/import-body-limit.js');
const { CustomerImportController } = require('../dist/customer-imports/customer-import.controller.js');
const { CustomerImportService } = require('../dist/customer-imports/customer-import.service.js');
const { WalletService } = require('../dist/wallet/wallet.service.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'ab'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);
const HEADER = '이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항,생년월일,거주동네';
const csv = (...rows) => [HEADER, ...rows].join('\n');
let app;
let base;

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic CA'), ($2, 'Synthetic CB')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.user_membership (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [CustomerImportController], providers: [DatabaseService, CustomerImportService, WalletService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  useImportBodyLimit(app);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'batch_job', 'wallet_entry', 'customer_pass', 'customer_notes', 'customer', 'shop_settings', 'user_membership']) {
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

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
// envelope: true면 공통 표현(success·data·error)을 고른다(해나 12/07 CSV 공통 응답 설계).
async function post(path, body, { cookie = ownerA, key = randomUUID(), raw, envelope = false } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: envelope ? ENVELOPE : 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed'),
    type: res.headers.get('content-type')?.split(';')[0], vary: res.headers.get('vary') };
}
const preview = (content, opts) => post('/api/customer-imports/preview', { fileName: '합성 장부.csv', content }, { key: null, ...opts });
const run = (content, opts) => post('/api/customer-imports', { fileName: '합성 장부.csv', content }, opts);
const count = async (table, shop = shopA) => Number((await admin.query(`SELECT count(*) FROM crm.${table} WHERE shop_id = $1`, [shop])).rows[0].count);

test('세션이 없으면 401', async () => {
  assert.equal((await preview(csv('김하늘,,,,,,,'), { cookie: null })).status, 401);
  assert.equal((await run(csv('김하늘,,,,,,,'), { cookie: null })).status, 401);
});

test('미리 보기는 저장하지 않고, 가져오기와 같은 건수를 보여 준다', async () => {
  const content = csv(
    '미리하늘,010-0000-7001,30000,윤곽,3,민감성 피부,1990.3.5,합성동',
    '미리하늘,01000007001,30000,등관리,0,,,',
    '미리지민,,-30000,,,,,',
    '오류고객,,abc,,,,,',
  );
  const before = await count('customer');
  const seen = await preview(content);
  assert.equal(seen.status, 200);
  assert.equal(await count('customer'), before, '미리 보기는 아무것도 만들지 않는다');
  assert.equal(await count('batch_job'), 0);
  assert.deepEqual(seen.body.rows.map((r) => r.status), ['created', 'merged', 'created', 'error']);
  assert.equal(seen.body.rows[0].name, '미리하늘', '화면 표시용 이름');

  const done = await run(content);
  assert.equal(done.status, 201);
  assert.deepEqual(done.body.totals, seen.body.totals, '미리 본 결과 = 가져온 결과');
  assert.equal(done.body.alreadyImported, false);
  assert.equal(done.body.fileName, '합성 장부.csv');
  assert.match(done.body.id, /^[0-9a-f-]{36}$/u);
});

test('가져오기: 고객·기록·선불·횟수권이 csv로 생기고, 0은 거래 없음·음수는 그대로', async () => {
  const content = csv('가져하늘,010-0000-7101,30000,윤곽,3,첫 기록,1991-01-02,합성동', '가져하늘,01000007101,,등관리,0,,,', '가져지민,,-20000,리프팅,-1,,,');
  const res = await run(content);
  assert.equal(res.status, 201);
  const { rows: customers } = await admin.query(
    "SELECT id, name, phone, birthdate::text, neighborhood, created_source FROM crm.customer WHERE shop_id = $1 AND name LIKE '가져%' ORDER BY phone NULLS FIRST", [shopA]);
  assert.deepEqual(customers.map((c) => [c.name, c.phone, c.birthdate, c.neighborhood, c.created_source]), [
    ['가져지민', null, null, null, 'csv'],
    ['가져하늘', '01000007101', '1991-01-02', '합성동', 'csv'],
  ]);
  const [jimin, haneul] = customers;
  const { rows: notes } = await admin.query('SELECT content, created_source FROM crm.customer_notes WHERE shop_id = $1 AND customer_id = $2', [shopA, haneul.id]);
  assert.deepEqual(notes, [{ content: '첫 기록', created_source: 'csv' }]);
  const entries = async (customerId) => (await admin.query(
    `SELECT e.unit_type, p.name AS pass, e.label, e.signed_delta FROM crm.wallet_entry e LEFT JOIN crm.customer_pass p ON p.id = e.pass_id
      WHERE e.shop_id = $1 AND e.customer_id = $2 ORDER BY e.unit_type, p.name`, [shopA, customerId])).rows;
  assert.deepEqual(await entries(haneul.id), [
    { unit_type: 'amount', pass: null, label: 'opening_balance', signed_delta: 30000 },
    { unit_type: 'sessions', pass: '윤곽', label: 'opening_balance', signed_delta: 3 },
  ], '등관리 0회는 거래 없이 횟수권만');
  // 정렬은 JS에서 — DB 정렬 규칙(collation)이 로컬과 CI가 달라 한글 순서가 바뀐다.
  const { rows: passes } = await admin.query('SELECT name FROM crm.customer_pass WHERE shop_id = $1 AND customer_id = $2', [shopA, haneul.id]);
  assert.deepEqual(passes.map((p) => p.name).sort(), ['등관리', '윤곽'].sort());
  assert.deepEqual(await entries(jimin.id), [
    { unit_type: 'amount', pass: null, label: 'opening_balance', signed_delta: -20000 },
    { unit_type: 'sessions', pass: '리프팅', label: 'opening_balance', signed_delta: -1 },
  ]);

  const { rows: [job] } = await admin.query("SELECT file_name, totals, result AS report, created_by FROM crm.batch_job WHERE shop_id = $1 AND id = $2 AND kind = 'customer_import'", [shopA, res.body.id]);
  assert.equal(job.created_by, userA);
  assert.deepEqual(job.totals, res.body.totals);
  assert.equal(JSON.stringify(job.report).includes('가져'), false, '저장한 리포트에는 이름이 없다(설계 D10)');
});

test('같은 파일은 한 번만: 다른 키로 다시 올리면 200 + 처음 결과(이름 없음), 아무것도 안 생김', async () => {
  const content = csv('한번하늘,010-0000-7201,,,,,,', '한번지민,,,,,,,');
  const first = await run(content);
  assert.equal(first.status, 201);
  const customers = await count('customer');
  const again = await run(content);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyImported, true);
  assert.equal(again.body.id, first.body.id);
  assert.deepEqual(again.body.totals, first.body.totals);
  assert.ok(again.body.rows.every((r) => r.name === null));
  assert.equal(await count('customer'), customers, '번호 없는 고객도 두 번 생기지 않는다');
});

test('엑셀에서 다시 저장해 BOM·줄바꿈(CRLF)만 바뀐 같은 장부도 같은 파일로 본다(#148 리뷰)', async () => {
  const first = await run(csv('줄바꿈지민,,,,,,,', '줄바꿈하늘,010-0000-7601,,,,,,'));
  assert.equal(first.status, 201);
  const customers = await count('customer');
  const resaved = await run('\uFEFF' + csv('줄바꿈지민,,,,,,,', '줄바꿈하늘,010-0000-7601,,,,,,').replaceAll('\n', '\r\n') + '\r\n');
  assert.equal(resaved.status, 200);
  assert.equal(resaved.body.id, first.body.id);
  assert.equal(await count('customer'), customers, '번호 없는 고객이 두 번 생기지 않는다');
  const edited = await run(csv('줄바꿈지민,,1000,,,,,', '줄바꿈하늘,010-0000-7601,,,,,,'));
  assert.equal(edited.status, 201, '글자 내용이 다르면 다른 파일');
});

test('같은 키 재전송은 처음 응답 그대로, 같은 키에 다른 파일은 422', async () => {
  const key = randomUUID();
  const content = csv('재전송하늘,010-0000-7301,,,,,,');
  const first = await run(content, { key });
  const replay = await run(content, { key });
  assert.equal(replay.status, 201);
  assert.equal(replay.replayed, 'true');
  assert.deepEqual(replay.body, first.body);
  const other = await run(csv('다른하늘,,,,,,,'), { key });
  assert.equal(other.status, 422);
  assert.equal(other.body.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('매장에 이미 있는 번호는 건너뛰고, 같은 이름+잔액 고객은 경고 — 다른 매장 고객은 상관없음', async () => {
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '있던하늘', '01000007401', 'web_manual')", [shopA]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, active, deactivated_at, created_source) VALUES ($1, '숨긴하늘', '01000007402', false, now(), 'web_manual')", [shopA]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '비슷지민', null, 'web_manual')", [shopA]);
  await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '남의하늘', '01000007403', 'web_manual')", [shopB]);
  const res = await preview(csv('새하늘,010-0000-7401,,,,,,', '새숨김,01000007402,,,,,,', '비슷 지민,,,,,,,', '남의하늘,01000007403,,,,,,'));
  assert.deepEqual(res.body.rows.map((r) => [r.status, r.issues.map((i) => i.code)]), [
    ['skipped_existing', ['PHONE_EXISTS']],
    ['skipped_existing', ['PHONE_EXISTS']],
    ['created', ['PHONE_MISSING', 'EXISTING_SIMILAR']],
    ['created', []],
  ]);
});

test('다른 매장 세션으로 가져오면 그 매장에만 생긴다', async () => {
  const res = await run(csv('비매장고객,010-0000-7501,,,,,,'), { cookie: ownerB });
  assert.equal(res.status, 201);
  const { rows } = await admin.query("SELECT shop_id FROM crm.customer WHERE name = '비매장고객'");
  assert.deepEqual(rows.map((r) => r.shop_id), [shopB]);
});

test('파일을 읽을 수 없으면 422 CSV_INVALID, 요청 형식이 틀리면 422 VALIDATION_FAILED, 키가 없으면 400', async () => {
  const bad = await preview('전화번호\n01000000001');
  assert.equal(bad.status, 422);
  assert.deepEqual([bad.body.code, bad.body.details], ['CSV_INVALID', { reason: 'NAME_COLUMN_MISSING' }]);
  const tooMany = await run(['이름', ...Array.from({ length: 2001 }, (_, i) => `합성${i}`)].join('\n'));
  assert.deepEqual([tooMany.status, tooMany.body.details], [422, { reason: 'TOO_MANY_ROWS', maxRows: 2000 }]);
  const unclosed = await preview('이름\n"합성');
  assert.deepEqual(unclosed.body.details, { reason: 'UNCLOSED_QUOTE', line: 2 });
  const shape = await post('/api/customer-imports/preview', { content: '이름\n합성', extra: 1 }, { key: null });
  assert.equal(shape.status, 422);
  assert.equal(shape.body.code, 'VALIDATION_FAILED');
  assert.deepEqual(shape.body.details.fields.map((f) => f.field).sort(), ['extra', 'fileName']);
  assert.equal((await run(csv('키없음,,,,,,,'), { key: null })).status, 400);
});

test('본문 한도: 1MB 이하 CSV는 받고(기본 100KB 넘어도), content가 1MB를 넘거나 JSON이 2MB를 넘으면 413', async () => {
  const filler = (bytes) => ['이름,비고', ...Array.from({ length: Math.ceil(bytes / 1000) }, () => `합성,${'x'.repeat(990)}`)].join('\n');
  const mid = filler(160_000);
  assert.ok(Buffer.byteLength(mid) > 150_000);
  assert.equal((await preview(mid)).status, 200, 'Nest 기본 한도(100KB)를 넘어도 받는다');
  const small = ['이름,비고', ...Array.from({ length: 900 }, () => `합성,${'x'.repeat(1100)}`)].join('\n');
  assert.ok(Buffer.byteLength(small) > 900_000 && Buffer.byteLength(small) <= 1_048_576);
  assert.equal((await preview(small)).status, 200, '1MB 이하');
  const over = await preview('이름\n' + '가'.repeat(360_000));
  assert.ok(Buffer.byteLength('가'.repeat(360_000)) > 1_048_576);
  assert.deepEqual([over.status, over.body.code], [413, 'PAYLOAD_TOO_LARGE']);
  const huge = await preview(null, { raw: JSON.stringify({ fileName: 'a.csv', content: 'x'.repeat(2_200_000) }) });
  assert.deepEqual([huge.status, huge.body.code], [413, 'PAYLOAD_TOO_LARGE']);
});

function assertEnvelope(res, status, name) {
  assert.deepEqual([res.status, res.type, res.body.success, res.body.error], [status, ENVELOPE, true, null]);
  assert.match(res.vary ?? '', /Accept/i);
  assert.deepEqual(Object.keys(res.body.data), [name]);
  return res.body.data[name];
}
function assertFailure(res, status, code) {
  assert.deepEqual([res.status, res.type, res.body.success, res.body.data, res.body.error.code], [status, ENVELOPE, false, null, code]);
  return res.body.error;
}

test('공통 응답 I1: 공통 표현을 고르면 미리 보기 report·가져오기 customerImport로 감싸고, 같은 파일 재업로드 200도 감싼다', async () => {
  const content = csv('감싸기하늘,010-0000-7801,10000,,,,,', '감싸기지민,,,,,,,');
  const plain = await preview(content);
  assert.deepEqual([plain.type, plain.body.success], ['application/json', undefined]);
  assert.deepEqual(assertEnvelope(await preview(content, { envelope: true }), 200, 'report'), plain.body);
  const first = assertEnvelope(await run(content, { envelope: true }), 201, 'customerImport');
  assert.deepEqual([first.alreadyImported, first.totals], [false, plain.body.totals]);
  const again = assertEnvelope(await run(content, { envelope: true }), 200, 'customerImport');
  assert.deepEqual([again.alreadyImported, again.id], [true, first.id]);
});

test('공통 응답 I2: 옛 표현으로 가져온 키를 공통 표현으로 재시도하면 재생하고, 401·422는 details를 그대로 싣는다', async () => {
  const key = randomUUID();
  const content = csv('재생하늘,010-0000-7901,,,,,,');
  const legacy = await run(content, { key });
  const customers = await count('customer');
  const retried = await run(content, { key, envelope: true });
  assert.equal(retried.replayed, 'true');
  assert.deepEqual(assertEnvelope(retried, 201, 'customerImport'), legacy.body, '저장된 본문을 공통 표현으로만 감싼다');
  assert.equal(await count('customer'), customers, '한 번만 저장');
  assertFailure(await run(csv('다른하늘,,,,,,,'), { key, envelope: true }), 422, 'IDEMPOTENCY_KEY_REUSED');
  assertFailure(await preview(content, { cookie: null, envelope: true }), 401, 'UNAUTHENTICATED');
  const bad = assertFailure(await preview('전화번호\n01000000001', { envelope: true }), 422, 'CSV_INVALID');
  assert.deepEqual(bad.details, { reason: 'NAME_COLUMN_MISSING' });
});

test('공통 응답 I3: 깨진 JSON 400, content 1MB 초과·JSON 2MB 초과 413이 공통 오류이고, 일반 JSON 요청이면 지금 모양이다', async () => {
  for (const path of ['/api/customer-imports/preview', '/api/customer-imports']) {
    assertFailure(await post(path, null, { raw: '{"content":', envelope: true }), 400, 'BAD_REQUEST');
  }
  assertFailure(await preview('이름\n' + '가'.repeat(360_000), { envelope: true }), 413, 'PAYLOAD_TOO_LARGE');
  const huge = JSON.stringify({ fileName: 'a.csv', content: 'x'.repeat(2_200_000) });
  const wrapped = assertFailure(await preview(null, { raw: huge, envelope: true }), 413, 'PAYLOAD_TOO_LARGE');
  assert.deepEqual([wrapped.message, wrapped.details], ['파일이 너무 커요.', { maxBytes: 1_048_576 }]);
  assert.match((await preview(null, { raw: huge, envelope: true })).vary ?? '', /Accept/i);
  const plain = await preview(null, { raw: huge });
  assert.deepEqual([plain.status, plain.type, plain.body.code, plain.body.success], [413, 'application/json', 'PAYLOAD_TOO_LARGE', undefined]);
});
