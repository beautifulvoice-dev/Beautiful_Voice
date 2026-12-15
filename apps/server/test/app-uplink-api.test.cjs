// 앱 수집 올리기 API(app-uplink.openapi.yaml, #297 가4·가5). 합성 데이터만 — 번호는 010-0000 대역, 이름·본문은 [합성].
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
const { AppUplinkController } = require('../dist/app-uplink/app-uplink.controller.js');
const { RECORDING_STORE } = require('../dist/app-uplink/recording-store.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = 'cd'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined, BV_CONTACT_DEDUPE_KEY: 'synthetic-dedupe-key',
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const key = Buffer.from(SECRET, 'hex');
const bearerA = signCookie(key, APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
const bearerB = signCookie(key, APP_SESSION_PURPOSE, `${userB}:${shopB}`, 600);
const cookieA = 'bv_session=' + signCookie(key, 'owner-session', `${userA}:${shopA}`, 600);
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
let app;
let base;

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic uplink A'), ($2, 'Synthetic uplink B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [AppUplinkController], providers: [DatabaseService, { provide: RECORDING_STORE, useValue: { put: async () => {} } }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  useImportBodyLimit(app);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'event_log', 'inbound_contact', 'shop_member']) {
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

async function send(path, body, { bearer = bearerA, cookie, idem = randomUUID(), accept, raw } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  else headers.Authorization = `Bearer ${bearer}`;
  if (idem) headers['Idempotency-Key'] = idem;
  if (accept) headers.Accept = accept;
  const res = await fetch(`${base}/api/app/${path}`, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') };
}
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const text = (over = {}) => ({
  clientContactId: `ntf:${randomUUID()}`, channel: 'sms', transport: 'sms', direction: 'inbound', capturePath: 'notification',
  occurredAt: minutesAgo(5), counterpartPhone: '01000000201', senderLabel: '합성 손님', text: `[합성] 내일 2시 예약 되나요? ${randomUUID().slice(0, 8)}`,
  isSavedContact: false, ...over,
});
const call = (over = {}) => ({
  clientContactId: `call:${randomUUID()}`, direction: 'inbound', outcome: 'answered', occurredAt: minutesAgo(3), durationMs: 95_000,
  counterpartPhone: '01000000202', senderLabel: null, isSavedContact: true, ...over,
});
const row = async (shop, clientContactId) => (await admin.query(
  `SELECT channel, transport, direction, capture_path, is_saved_contact, raw_text, duration_ms, session_id, dedupe_hmac IS NOT NULL AS hmac
     FROM crm.inbound_contact WHERE shop_id = $1 AND client_contact_id = $2`, [shop, clientContactId])).rows[0];

test('웹 쿠키로는 못 올린다 — 403 APP_SESSION_REQUIRED, 토큰 없으면 401', async () => {
  const web = await send('contacts', { contacts: [text()] }, { cookie: cookieA });
  assert.equal(web.status, 403);
  assert.equal(web.body.code, 'APP_SESSION_REQUIRED');
  assert.equal((await send('contacts', { contacts: [text()] }, { bearer: 'nope' })).status, 401);
});

test('글 묶음: 건마다 결과(맨몸 JSON), 값 규칙을 어긴 건만 거절하고 나머지는 받는다', async () => {
  const ok = text();
  const kakao = text({ channel: 'kakao', transport: null, counterpartPhone: null, senderLabel: '합성 카톡', text: '[합성] 토요일 오전 자리?' });
  const bad = [
    text({ counterpartPhone: '010-0000-0203' }), text({ channel: 'kakao', transport: 'rcs' }), text({ senderLabel: '가'.repeat(81) }),
    text({ occurredAt: new Date(Date.now() + 3_600_000).toISOString() }), text({ text: '가'.repeat(20_001) }),
  ];
  const res = await send('contacts', { contacts: [ok, kakao, ...bad] });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body), ['results']);
  assert.deepEqual(res.body.results.map((r) => r.clientContactId), [ok, kakao, ...bad].map((c) => c.clientContactId), '보낸 순서 그대로');
  assert.deepEqual(res.body.results.map((r) => r.result), ['accepted', 'accepted', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
  assert.deepEqual(res.body.results.slice(2).map((r) => r.rejectCode),
    ['PHONE_FORMAT', 'TRANSPORT_CHANNEL_MISMATCH', 'LABEL_TOO_LONG', 'OCCURRED_AT_RANGE', 'TEXT_TOO_LONG']);
  assert.equal('rejectCode' in res.body.results[0], false);
  assert.deepEqual(await row(shopA, ok.clientContactId), {
    channel: 'sms', transport: 'sms', direction: 'inbound', capture_path: 'notification', is_saved_contact: false,
    raw_text: ok.text, duration_ms: null, session_id: null, hmac: true,
  });
  for (const b of bad) assert.equal(await row(shopA, b.clientContactId), undefined);
});

test('같은 키·같은 본문은 처음 결과 재생, 같은 clientContactId를 새 키로 보내면 duplicate', async () => {
  const contact = text();
  const idem = randomUUID();
  const first = await send('contacts', { contacts: [contact] }, { idem });
  const replay = await send('contacts', { contacts: [contact] }, { idem });
  assert.deepEqual(replay.body, first.body);
  assert.equal(replay.replayed, 'true');
  const again = await send('contacts', { contacts: [contact] });
  assert.deepEqual(again.body.results[0], { clientContactId: contact.clientContactId, result: 'duplicate', contactId: first.body.results[0].contactId });
});

test('다른 길로 180초 안에 온 같은 글은 한 건 — 같은 묶음 안이어도, 말소된 뒤에는 erased', async () => {
  const viaNotification = text({ text: '[합성]  모레 11시   가능할까요?' });
  const viaInbox = text({ clientContactId: `sms:${randomUUID()}`, capturePath: 'sms_inbox', occurredAt: minutesAgo(4), text: '[합성] 모레 11시 가능할까요?' });
  const res = await send('contacts', { contacts: [viaNotification, viaInbox] });
  assert.deepEqual(res.body.results.map((r) => r.result), ['accepted', 'duplicate']);
  assert.equal(res.body.results[1].contactId, res.body.results[0].contactId);
  assert.equal(await row(shopA, viaInbox.clientContactId), undefined);
  // 다른 사람이 같은 글을 보내면 다른 건이다.
  const other = await send('contacts', { contacts: [text({ ...viaInbox, clientContactId: `sms:${randomUUID()}`, counterpartPhone: '01000000299' })] });
  assert.equal(other.body.results[0].result, 'accepted');

  await admin.query("SELECT crm.erase_inbound_contact($1, $2, 'retention.judged_72h')", [shopA, res.body.results[0].contactId]);
  const resend = await send('contacts', { contacts: [viaNotification, text({ ...viaInbox, clientContactId: `rcs:${randomUUID()}` })] });
  assert.deepEqual(resend.body.results.map(({ result, contactId }) => ({ result, contactId })),
    [{ result: 'erased', contactId: null }, { result: 'erased', contactId: null }]);
});

test('매장 격리: 다른 매장의 같은 clientContactId·같은 글은 따로 받고, 서로 보이지 않는다', async () => {
  const contact = text();
  const a = await send('contacts', { contacts: [contact] });
  const b = await send('contacts', { contacts: [contact] }, { bearer: bearerB });
  assert.equal(a.body.results[0].result, 'accepted');
  assert.equal(b.body.results[0].result, 'accepted');
  assert.notEqual(a.body.results[0].contactId, b.body.results[0].contactId);
  assert.ok(await row(shopB, contact.clientContactId));
});

test('요청 모양이 틀리면 묶음 전체 422(아무것도 안 들어감), 공통 응답은 Accept로', async () => {
  const good = text();
  const shape = await send('contacts', { contacts: [good, { ...text(), channel: 'email' }] });
  assert.equal(shape.status, 422);
  assert.equal(shape.body.code, 'VALIDATION_FAILED');
  assert.deepEqual(shape.body.details.fields, [{ field: 'contacts[1].channel', code: 'INVALID' }]);
  assert.equal(await row(shopA, good.clientContactId), undefined);
  assert.equal((await send('contacts', { contacts: Array.from({ length: 51 }, () => text()) })).status, 422);
  assert.equal((await send('contacts', { contacts: [{ ...text(), shopId: shopB }] })).status, 422);
  assert.equal((await send('contacts', { contacts: [text()] }, { idem: null })).status, 400);

  const envelope = await send('contacts', { contacts: [text()] }, { accept: ENVELOPE });
  assert.deepEqual(Object.keys(envelope.body), ['success', 'data', 'error']);
  assert.equal(envelope.body.data.contacts[0].result, 'accepted');
  const broken = await send('contacts', null, { raw: '{"contacts": [', accept: ENVELOPE });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error.code, 'BAD_REQUEST');
});

test('통화: 새로 받으면 201, 다시 오면 200 duplicate, 번호 형식이 틀리면 200 rejected, 모양이 틀리면 422', async () => {
  const answered = call();
  const first = await send('calls', answered);
  assert.equal(first.status, 201);
  assert.equal(first.body.result, 'accepted');
  assert.deepEqual(await row(shopA, answered.clientContactId), {
    channel: 'call', transport: null, direction: 'inbound', capture_path: 'call_event', is_saved_contact: true,
    raw_text: null, duration_ms: 95_000, session_id: null, hmac: false,
  });
  const again = await send('calls', answered);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { result: 'duplicate', contactId: first.body.contactId });

  const missed = await send('calls', call({ outcome: 'missed', durationMs: 0, counterpartPhone: null }));
  assert.equal(missed.status, 201);
  const badPhone = await send('calls', call({ counterpartPhone: '+821000000203' }));
  assert.deepEqual([badPhone.status, badPhone.body], [200, { result: 'rejected', contactId: null, rejectCode: 'PHONE_FORMAT' }]);
  assert.equal((await send('calls', call({ outcome: 'ringing' }))).status, 422);
  assert.equal((await send('calls', call({ durationMs: -1 }))).status, 422);
  const envelope = await send('calls', call(), { accept: ENVELOPE });
  assert.equal(envelope.body.data.call.result, 'accepted');
});
