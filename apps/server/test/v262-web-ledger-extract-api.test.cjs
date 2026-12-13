// 종이 장부 사진 판독 API(v2.6.2 웹 W10, AC-WEB-64·66·67) — Nest 앱 + 가짜 세션 DB + 가짜 판독 어댑터. 실제 DB·모델 없음.
// 서약 없음 422, 형식·크기·장 수 422, 모델 연결 실패 503, 못 읽은 사진은 failedPhotos, 사진·이름은 디스크·DB·기록에 남지 않음,
// 같은 키 재전송은 같은 매장에서만 재생. 합성 데이터만(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Logger, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { DatabaseService } = require('../dist/database.service.js');
const { LedgerImportController } = require('../dist/ledger-import/ledger-import.controller.js');
const { HttpLedgerReader, LEDGER_READER, parseReading, ReaderUnavailable } = require('../dist/ledger-import/ledger-reader.js');
const { toLedgerRows } = require('../dist/ledger-import/ledger-rules.js');
const { signCookie } = require('../dist/owner-session.js');

const SECRET = 'ef'.repeat(32);
const [userA, shopA, userB, shopB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const owners = new Map([[userA, shopA], [userB, shopB]]);
// 가드가 쓰는 두 메서드만. 판독은 DB를 쓰지 않으므로 다른 메서드를 부르면 실패한다.
const database = { findOwnerShop: async (userId) => owners.get(userId) ?? null, ownerConsentAccepted: async () => true };
const cookieOf = (userId) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${userId}:${owners.get(userId)}`, 60);

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
// 가짜 판독: 사진 마지막 바이트로 결과를 고른다. 0x00 = 읽지 못함, 0xee = 모델 연결 실패.
const reads = [];
const reader = {
  async read(photo, rule) {
    reads.push({ mime: photo.mime, rule });
    const tag = photo.data.at(-1);
    if (tag === 0xee) throw new ReaderUnavailable();
    if (tag === 0) return null;
    return [{ name: `합성손님${tag}`, phone: '010-0000-0001', passes: [{ name: '윤곽 10회권', total: 10, mark: 3 }],
      memos: [{ fromLine: 1, toLine: 1, text: '잔액 30,000' }], box: { x: 0, y: 0.1, w: 1, h: 0.2 } }];
  },
};
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const saved = Object.fromEntries([...Object.keys(env), 'BV_OWNER_CONSENT_VERSION'].map((k) => [k, process.env[k]]));
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  delete process.env.BV_OWNER_CONSENT_VERSION;
  class TestModule {}
  Module({ controllers: [LedgerImportController], providers: [{ provide: DatabaseService, useValue: database }, { provide: LEDGER_READER, useValue: reader }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function extract({ photos = [JPEG], pledge = 'agreed', tallyRule = 'paren_used', key = randomUUID(), user = userA, type = 'image/jpeg' } = {}) {
  const form = new FormData();
  for (const photo of photos) form.append('photos', new Blob([photo], { type }), 'ledger.jpg');
  if (pledge) form.append('pledge', pledge);
  if (tallyRule) form.append('tallyRule', tallyRule);
  const headers = { Cookie: cookieOf(user) };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}/api/ledger-imports/extract`, { method: 'POST', headers, body: form });
  return { status: res.status, replayed: res.headers.get('idempotent-replayed'), body: await res.json() };
}
const tagged = (tag) => Buffer.concat([JPEG, Buffer.from([tag])]);

test('서약에 표시하지 않으면 422 PLEDGE_REQUIRED이고 모델에 보내지 않는다', async () => {
  reads.length = 0;
  const res = await extract({ pledge: null });
  assert.equal(res.status, 422);
  assert.deepEqual(res.body, { success: false, data: null, error: { code: 'PLEDGE_REQUIRED', message: res.body.error.message, details: {} } });
  assert.equal(reads.length, 0);
});

test('사진 형식·크기·장 수·없음은 422 PHOTO_INVALID(details.reason)', async () => {
  reads.length = 0;
  assert.deepEqual((await extract({ photos: [Buffer.from('GIF89a')], type: 'image/jpeg' })).body.error.details, { reason: 'TYPE', photoIndex: 0 });
  assert.deepEqual((await extract({ photos: [Buffer.alloc(10 * 1024 * 1024 + 1, 0xff)] })).body.error.details, { reason: 'TOO_LARGE' });
  assert.deepEqual((await extract({ photos: Array(21).fill(JPEG) })).body.error.details, { reason: 'TOO_MANY' });
  const big = Buffer.concat([JPEG, Buffer.alloc(9 * 1024 * 1024, 1)]);
  assert.deepEqual((await extract({ photos: Array(7).fill(big) })).body.error.details, { reason: 'TOO_LARGE' }, '합계 60MB 넘음');
  const none = await extract({ photos: [] });
  assert.equal(none.status, 422);
  assert.deepEqual(none.body.error.details, { reason: 'NONE' });
  assert.equal(reads.length, 0);
});

test('Idempotency-Key가 없으면 400, 횟수 읽는 법이 목록 밖이면 422', async () => {
  assert.equal((await extract({ key: null })).body.error.code, 'INVALID_IDEMPOTENCY_KEY');
  const rule = await extract({ tallyRule: 'guess' });
  assert.equal(rule.status, 422);
  assert.equal(rule.body.error.code, 'VALIDATION_FAILED');
});

test('3장 중 1장을 못 읽으면 읽은 2장의 줄과 failedPhotos. 남은 횟수·잔액은 코드가 계산한다', async () => {
  reads.length = 0;
  const res = await extract({ photos: [tagged(1), tagged(0), Buffer.concat([PNG, Buffer.from([3])])] });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const { rows, failedPhotos } = res.body.data.ledgerExtract;
  assert.deepEqual(failedPhotos, [1]);
  assert.deepEqual(rows.map((r) => [r.photoIndex, r.name, r.phone, r.prepaidBalance, r.passName, r.passRemaining]), [
    [0, '합성손님1', '01000000001', 30000, '윤곽 10회권', 7],
    [2, '합성손님3', '01000000001', 30000, '윤곽 10회권', 7],
  ]);
  assert.deepEqual(reads.map((r) => r.mime), ['image/jpeg', 'image/jpeg', 'image/png']);
  assert.ok(reads.every((r) => r.rule === 'paren_used'));
});

test('모델에 닿지 못하면 503 EXTRACT_UNAVAILABLE, 같은 키로 다시 보낼 수 있다', async () => {
  const key = randomUUID();
  const res = await extract({ photos: [tagged(1), tagged(0xee)], key });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'EXTRACT_UNAVAILABLE');
  const retry = await extract({ photos: [tagged(1)], key });
  assert.equal(retry.status, 200, '실패는 저장하지 않아 같은 키를 다시 쓸 수 있다');
});

test('모델 연결이 끊기면 남은 사진은 모델에 보내지 않는다', async () => {
  reads.length = 0;
  const res = await extract({ photos: [tagged(0xee), ...Array.from({ length: 11 }, () => tagged(1))] });
  assert.equal(res.status, 503);
  assert.ok(reads.length <= 5, `동시에 보낸 것(최대 5장)까지만 — 보낸 장 수 ${reads.length}`);
});

test('사진은 디스크에 쓰지 않고, 기록에는 장 수·줄 수만 남는다', async (t) => {
  const writes = [];
  for (const name of ['writeFile', 'writeFileSync', 'createWriteStream', 'appendFile', 'appendFileSync']) {
    t.mock.method(fs, name, () => { writes.push(name); throw new Error(`unexpected ${name}`); });
  }
  t.mock.method(fs.promises, 'writeFile', async () => { writes.push('promises.writeFile'); });
  const logs = [];
  t.mock.method(Logger.prototype, 'log', function (message) { logs.push(String(message)); });
  const res = await extract({ photos: [tagged(5), tagged(0)] });
  assert.equal(res.status, 200);
  assert.deepEqual(writes, []);
  assert.deepEqual(logs, ['ledger extract photos=2 rows=1 failed=1']);
  assert.ok(!logs.join().includes('합성손님'));
});

test('같은 키·같은 사진은 처음 결과를 재생하고, 다른 사진이면 422. 다른 매장의 같은 키는 섞이지 않는다', async () => {
  const key = randomUUID();
  reads.length = 0;
  const first = await extract({ photos: [tagged(7)], key });
  const again = await extract({ photos: [tagged(7)], key });
  assert.equal(again.status, 200);
  assert.equal(again.replayed, 'true');
  assert.deepEqual(again.body, first.body);
  assert.equal(reads.length, 1, '재생은 모델을 다시 부르지 않는다');
  assert.equal((await extract({ photos: [tagged(8)], key })).body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  const other = await extract({ photos: [tagged(9)], key, user: userB });
  assert.equal(other.status, 200);
  assert.equal(other.replayed, null);
  assert.equal(other.body.data.ledgerExtract.rows[0].name, '합성손님9');
});

test('로그인하지 않으면 401이고 사진을 읽지 않는다', async () => {
  reads.length = 0;
  const form = new FormData();
  form.append('photos', new Blob([JPEG]), 'a.jpg');
  form.append('pledge', 'agreed');
  const res = await fetch(`${base}/api/ledger-imports/extract`, { method: 'POST', headers: { 'Idempotency-Key': randomUUID() }, body: form });
  assert.equal(res.status, 401);
  assert.equal(reads.length, 0);
});

test('모델 답 모양이 다르거나 읽을 수 없다고 하면 그 사진은 실패(null)', () => {
  assert.equal(parseReading('not json'), null);
  assert.equal(parseReading('{"readable": false, "customers": []}'), null);
  assert.equal(parseReading('{"customers": {}}'), null);
  assert.deepEqual(parseReading('```json\n{"readable": true, "customers": [{"name": "박노을"}, 3]}\n```'),
    [{ name: '박노을', visits: [], memos: [], passes: [], unsure: [] }]);
  // 안쪽 구조가 틀려도 계산 규칙이 깨지지 않는다(요청 전체가 500이 되지 않게)
  const [odd] = parseReading('{"customers": [{"name": "박노을", "visits": {}, "memos": [null, "x"], "passes": [null], "unsure": "name"}]}');
  assert.deepEqual(odd, { name: '박노을', visits: [], memos: [], passes: [], unsure: [] });
  assert.equal(toLedgerRows(odd, 0, 'paren_used')[0].name, '박노을');
});

test('실제 어댑터: 200 뒤 본문을 받다 끊기면 연결 실패(503 쪽), 본문 JSON이 깨졌으면 그 사진만 실패', async (t) => {
  const env = { BV_LEDGER_VISION_BASE_URL: 'https://vision.example.test/v1', BV_LEDGER_VISION_API_KEY: 'test-key', BV_LEDGER_VISION_MODEL: 'test-model',
    BV_LEDGER_VISION_ZDR_CONFIRMED: 'true' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const photo = { data: JPEG, mime: 'image/jpeg' };
  // ZDR 확인 표시가 없으면 키가 있어도 보내지 않는다.
  process.env.BV_LEDGER_VISION_ZDR_CONFIRMED = 'false';
  const sent = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }));
  await assert.rejects(new HttpLedgerReader().read(photo, 'paren_used'), ReaderUnavailable);
  assert.equal(sent.mock.callCount(), 0);
  process.env.BV_LEDGER_VISION_ZDR_CONFIRMED = 'true';
  const broken = new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choi')); c.error(new Error('reset')); } }), { status: 200 });
  t.mock.method(globalThis, 'fetch', async () => broken);
  await assert.rejects(new HttpLedgerReader().read(photo, 'paren_used'), ReaderUnavailable);
  t.mock.method(globalThis, 'fetch', async () => new Response('not json', { status: 200 }));
  assert.equal(await new HttpLedgerReader().read(photo, 'paren_used'), null);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"customers": [{"name": "박노을"}]}' } }] }), { status: 200 }));
  assert.equal((await new HttpLedgerReader().read(photo, 'paren_used'))[0].name, '박노을');
});
