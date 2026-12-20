// 통화 녹음 올리기 API(app-uplink.openapi.yaml, #297 가6). 합성 소리 바이트만 — 실제 녹음은 쓰지 않는다. 저장소는 가짜.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test, before, after, beforeEach } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppUplinkController } = require('../dist/app-uplink/app-uplink.controller.js');
const { RECORDING_STORE, RecordingStoreUnavailable, recordingStoreFromEnv } = require('../dist/app-uplink/recording-store.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = '9a'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const key = Buffer.from(SECRET, 'hex');
const bearerA = signCookie(key, APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
const bearerB = signCookie(key, APP_SESSION_PURPOSE, `${userB}:${shopB}`, 600);
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
/** 가짜 저장소: 쓴 것을 모으고, fail을 켜면 실패한다. */
const store = { puts: [], mode: 'ok', async put(k, data, mime, sha) {
  if (this.mode === 'unavailable') throw new RecordingStoreUnavailable('off');
  if (this.mode === 'fail') throw new Error('synthetic s3 outage');
  this.puts.push({ key: k, bytes: data.length, mime, sha });
} };
let app;
let base;

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic rec A'), ($2, 'Synthetic rec B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  class TestModule {}
  Module({ controllers: [AppUplinkController], providers: [DatabaseService, { provide: RECORDING_STORE, useValue: store }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

beforeEach(() => {
  store.puts.length = 0;
  store.mode = 'ok';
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

const sha = (b) => createHash('sha256').update(b).digest('hex');
async function postCall(bearer = bearerA) {
  const clientContactId = `call:${randomUUID()}`;
  const res = await fetch(`${base}/api/app/calls`, {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ clientContactId, direction: 'inbound', outcome: 'answered', occurredAt: new Date(Date.now() - 60_000).toISOString(),
      durationMs: 42_000, counterpartPhone: '01000000301', senderLabel: null, isSavedContact: false }),
  });
  return { clientContactId, contactId: (await res.json()).contactId };
}
async function upload(clientContactId, audio = randomBytes(2048), { bearer = bearerA, idem = randomUUID(), meta, accept, noAudio } = {}) {
  const form = new FormData();
  form.append('meta', JSON.stringify(meta ?? { clientContactId, fileSha256: sha(audio), mimeType: 'audio/mp4', durationMs: 42_000 }));
  if (!noAudio) form.append('audio', new Blob([audio], { type: 'audio/mp4' }), 'synthetic.m4a');
  const headers = { Authorization: `Bearer ${bearer}` };
  if (idem) headers['Idempotency-Key'] = idem;
  if (accept) headers.Accept = accept;
  const res = await fetch(`${base}/api/app/calls/recordings`, { method: 'POST', headers, body: form });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed') };
}
const fileKey = async (shop, id) => (await admin.query('SELECT file_key FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2', [shop, id])).rows[0]?.file_key;

test('녹음을 저장소에 쓰고 통화 줄 키를 한 번 채운다(201), 다시 오면 200 duplicate, 같은 키는 재생', async () => {
  const call = await postCall();
  const audio = randomBytes(4096);
  const idem = randomUUID();
  const first = await upload(call.clientContactId, audio, { idem });
  assert.deepEqual([first.status, first.body], [201, { result: 'accepted', contactId: call.contactId }]);
  assert.deepEqual(store.puts, [{ key: `recordings/${shopA}/${call.contactId}/${sha(audio)}`, bytes: 4096, mime: 'audio/mp4', sha: sha(audio) }]);
  assert.equal(await fileKey(shopA, call.contactId), store.puts[0].key);
  assert.doesNotMatch(store.puts[0].key, /0100000/, '키에 번호를 넣지 않는다');

  const replay = await upload(call.clientContactId, audio, { idem });
  assert.deepEqual([replay.status, replay.body, replay.replayed], [201, first.body, 'true']);
  const other = await upload(call.clientContactId, randomBytes(512));
  assert.deepEqual([other.status, other.body], [200, { result: 'duplicate', contactId: call.contactId }]);
  assert.equal(store.puts.length, 1, '재생·duplicate는 다시 쓰지 않는다');
});

test('통화 줄이 없으면 404 CALL_NOT_FOUND, 다른 매장의 통화에도 못 붙인다', async () => {
  const missing = await upload(`call:${randomUUID()}`);
  assert.deepEqual([missing.status, missing.body.code], [404, 'CALL_NOT_FOUND']);
  const call = await postCall();
  const cross = await upload(call.clientContactId, randomBytes(64), { bearer: bearerB });
  assert.deepEqual([cross.status, cross.body.code], [404, 'CALL_NOT_FOUND']);
  assert.equal(await fileKey(shopA, call.contactId), null);
  assert.equal(store.puts.length, 0);
});

test('말소된 통화면 200 erased이고 저장소에 쓰지 않는다', async () => {
  const call = await postCall();
  await admin.query("SELECT crm.erase_inbound_contact($1, $2, 'retention.judged_72h')", [shopA, call.contactId]);
  const res = await upload(call.clientContactId);
  assert.deepEqual([res.status, res.body], [200, { result: 'erased', contactId: null }]);
  assert.equal(store.puts.length, 0);
});

test('해시가 다르면 422 FILE_HASH_MISMATCH, 모양이 틀리면 422, 키 없으면 400 — 아무것도 안 쓴다', async () => {
  const call = await postCall();
  const bad = await upload(call.clientContactId, randomBytes(64), {
    meta: { clientContactId: call.clientContactId, fileSha256: 'c'.repeat(64), mimeType: 'audio/mp4', durationMs: 1 } });
  assert.deepEqual([bad.status, bad.body.code], [422, 'FILE_HASH_MISMATCH']);
  for (const meta of [
    { clientContactId: call.clientContactId, fileSha256: 'c'.repeat(64), mimeType: 'video/mp4', durationMs: 1 },
    { clientContactId: call.clientContactId, fileSha256: 'c'.repeat(64), mimeType: 'audio/mp4', durationMs: -1 },
    { clientContactId: call.clientContactId, fileSha256: 'c'.repeat(64), mimeType: 'audio/mp4', durationMs: 1, phone: '01000000301' },
  ]) assert.equal((await upload(call.clientContactId, randomBytes(8), { meta })).status, 422);
  const noAudio = await upload(call.clientContactId, randomBytes(8), { noAudio: true });
  assert.deepEqual(noAudio.body.details.fields, [{ field: 'audio', code: 'REQUIRED' }]);
  assert.equal((await upload(call.clientContactId, randomBytes(8), { idem: null })).status, 400);
  assert.equal(store.puts.length, 0);
  assert.equal(await fileKey(shopA, call.contactId), null);
});

test('저장소가 없거나 실패하면 503이고 통화 줄은 그대로 — 나중에 다시 올리면 붙는다', async () => {
  const call = await postCall();
  const audio = randomBytes(1024);
  store.mode = 'unavailable';
  assert.equal((await upload(call.clientContactId, audio)).body.code, 'RECORDING_STORAGE_UNAVAILABLE');
  store.mode = 'fail';
  const failed = await upload(call.clientContactId, audio, { accept: ENVELOPE });
  assert.deepEqual([failed.status, failed.body.error.code], [503, 'RECORDING_STORAGE_FAILED']);
  assert.equal(await fileKey(shopA, call.contactId), null);
  store.mode = 'ok';
  const later = await upload(call.clientContactId, audio, { accept: ENVELOPE });
  assert.deepEqual([later.status, later.body.data.recording.result], [201, 'accepted']);
});

test('저장소 설정: 버킷이 없으면 받지 않는 저장소', async () => {
  await assert.rejects(recordingStoreFromEnv({}).put('k', Buffer.alloc(1), 'audio/mp4', 'a'.repeat(64)), RecordingStoreUnavailable);
  assert.equal(recordingStoreFromEnv({ BV_RECORDING_BUCKET: 'synthetic-bucket' }).constructor.name, 'S3RecordingStore');
});
