// 앱 생존 신호·수집 진단·정책 API(app-uplink.openapi.yaml, #297 가7·가8·가9). 합성 기기·합성 매장만.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { AppUplinkController } = require('../dist/app-uplink/app-uplink.controller.js');
const { RECORDING_STORE } = require('../dist/app-uplink/recording-store.js');
const { appPolicy, isCalendarDay } = require('../dist/app-uplink/app-device.js');
const { APP_SESSION_PURPOSE, hashSessionToken, newSessionToken, signCookie } = require('../dist/owner-session.js');

const SECRET = 'ef'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
  BV_OWNER_CONSENT_VERSION: undefined, BV_OWNER_CONSENT_TEXT: undefined,
  BV_APP_MIN_SUPPORTED_VERSION: '2.6.0', BV_APP_LATEST_VERSION: '2.6.3', BV_APP_LATEST_VERSION_CODE: '26',
  BV_APP_LATEST_SHA256: 'a'.repeat(64), BV_APP_LATEST_URL: 'https://example.test/bv-2.6.3.apk',
  BV_APP_RCS_READ_SHOPS: undefined, BV_APP_OVERLAY_SHADOW_SHOPS: undefined,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB] = Array.from({ length: 4 }, () => randomUUID());
const tokenA = newSessionToken();
const tokenB = newSessionToken();
const noDevice = signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${userA}:${shopA}`, 600);
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
let app;
let base;

const kstDay = (offset) => new Date(Date.now() + 9 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const beat = (over = {}) => ({
  appVersion: '2.6.2', versionCode: 25, edition: 'full', osRelease: '14',
  permissions: { notificationListener: true, smsRead: true, contacts: true, phoneState: true, callScreeningRole: false, batteryOptimizationExempt: true, overlay: false },
  capture: { notificationEnabled: true, kakaoEnabled: true, recordingUploadEnabled: false, lastNotificationAt: new Date().toISOString(), lastCallSyncAt: null, outboxBacklog: 2 },
  smsInbox: { lastSweepAt: null, inbound24h: 3, outbound24h: 1, lastErrorCode: null },
  rcs: { storeState: 'locked', fallbackState: 'guide_shown', readEnabled: false, lastReadAt: null, inbound24h: 0, outbound24h: 0, lastErrorCode: 'SECURITY_EXCEPTION' },
  ...over,
});

before(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic device A'), ($2, 'Synthetic device B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  for (const [shop, user, token, install] of [[shopA, userA, tokenA, 'install-synthetic-a-0001'], [shopB, userB, tokenB, 'install-synthetic-b-0001']]) {
    const { rows: [session] } = await admin.query(`INSERT INTO crm.owner_session (shop_id, user_id, surface, token_hash, expires_at)
      VALUES ($1, $2, 'app', $3, now() + interval '90 days') RETURNING id`, [shop, user, hashSessionToken(token)]);
    await admin.query(`INSERT INTO crm.app_device (shop_id, session_id, install_id, edition, app_version, version_code, os_release)
      VALUES ($1, $2, $3, 'full', '2.6.1', 24, '13')`, [shop, session.id, install]);
  }
  await admin.query(`INSERT INTO crm.action_cards (shop_id, kind, contact_id, payload, expires_at, priority_rank, available_at)
    VALUES ($1, 'inquiry', NULL, $2, now() + interval '1 day', 0, now())`,
  [shopA, { kind: 'inquiry', summary: '합성 문의', receivedAt: new Date().toISOString(), customerName: null, customerPhone: null, askedStartAt: null }]);
  class TestModule {}
  Module({ controllers: [AppUplinkController], providers: [DatabaseService, { provide: RECORDING_STORE, useValue: { put: async () => {} } }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'action_cards', 'app_device', 'owner_session', 'shop_member']) {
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

async function call(method, path, body, { token = tokenA, accept, idem = randomUUID() } = {}) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (method === 'POST') headers['Idempotency-Key'] = idem;
  if (accept) headers.Accept = accept;
  const res = await fetch(`${base}/api/app/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const device = async (shop = shopA) => (await admin.query(
  `SELECT heartbeat_at IS NOT NULL AS beat, heartbeat, rcs_store_state, rcs_fallback_state, app_version, version_code, capture_daily
     FROM crm.app_device WHERE shop_id = $1`, [shop])).rows[0];

test('생존 신호: 기기 칸을 바꾸고 대기 카드 수·새 판 지시를 돌려준다', async () => {
  const res = await call('POST', 'heartbeat', beat());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { pendingCardCount: 1, advice: ['update_available'] });
  const row = await device();
  assert.equal(row.beat, true);
  assert.deepEqual([row.rcs_store_state, row.rcs_fallback_state, row.app_version, row.version_code], ['locked', 'guide_shown', '2.6.2', 25]);
  assert.equal(row.heartbeat.capture.outboxBacklog, 2);
  assert.equal(row.heartbeat.rcs.lastErrorCode, 'SECURITY_EXCEPTION');
  assert.equal('storeState' in row.heartbeat.rcs, false, '칸으로 들어간 값은 jsonb에 두 번 싣지 않는다');
  // 다른 매장 기기는 그대로, 최신 판이면 지시 없음
  assert.equal((await device(shopB)).beat, false);
  assert.deepEqual((await call('POST', 'heartbeat', beat({ versionCode: 26, appVersion: '2.6.3' }))).body.advice, []);
  const envelope = await call('POST', 'heartbeat', beat(), { accept: ENVELOPE });
  assert.equal(envelope.body.data.heartbeat.pendingCardCount, 1);
});

test('생존 신호: 한글 문구·번호 같은 숫자·모르는 칸은 422, 기기 줄이 없으면 404', async () => {
  for (const bad of [
    beat({ rcs: { ...beat().rcs, lastErrorCode: '권한 없음' } }),
    beat({ smsInbox: { ...beat().smsInbox, lastErrorCode: 'E01000000101' } }),
    beat({ appVersion: '2.6.2-p1' }),
    { ...beat(), shopId: shopB },
  ]) assert.equal((await call('POST', 'heartbeat', bad)).status, 422);
  const missing = await call('POST', 'heartbeat', beat(), { token: noDevice });
  assert.deepEqual([missing.status, missing.body.code], [404, 'APP_DEVICE_NOT_FOUND']);
});

test('수집 진단: 증분을 더하고(204), 같은 키 재전송은 다시 안 더하고, 14일 지난 날은 지운다', async () => {
  await admin.query('UPDATE crm.app_device SET capture_daily = $2 WHERE shop_id = $1',
    [shopA, { [kstDay(-20)]: { 'capture.notification:sent': { seen: 1, dropped: 0, sent: 1 } } }]);
  const today = kstDay(0);
  const idem = randomUUID();
  const firstBody = { day: today, counts: [
    { category: 'capture.notification', reasonCode: 'sent', seen: 5, dropped: 1, sent: 4 },
    { category: 'capture.rcs', reasonCode: 'otp_or_bank', seen: 2, dropped: 2, sent: 0 },
  ] };
  const first = await call('POST', 'diagnostics', firstBody, { idem });
  assert.deepEqual([first.status, first.body], [204, null]);
  assert.equal((await call('POST', 'diagnostics', firstBody, { idem })).status, 204, '같은 키·같은 본문 재전송');
  const reused = await call('POST', 'diagnostics', { day: today, counts: [{ category: 'a', reasonCode: 'b', seen: 1, dropped: 0, sent: 1 }] }, { idem });
  assert.deepEqual([reused.status, reused.body.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
  await call('POST', 'diagnostics', { day: today, counts: [{ category: 'capture.notification', reasonCode: 'sent', seen: 9, dropped: 1, sent: 8 }] });
  assert.deepEqual((await device()).capture_daily, { [today]: {
    'capture.notification:sent': { seen: 14, dropped: 2, sent: 12 }, 'capture.rcs:otp_or_bank': { seen: 2, dropped: 2, sent: 0 },
  } });
  // 같은 값이라도 새 키면 한 번 더, 같은 요청 안의 같은 칸도 더한다.
  await call('POST', 'diagnostics', { day: today, counts: [
    { category: 'capture.rcs', reasonCode: 'otp_or_bank', seen: 2, dropped: 2, sent: 0 },
    { category: 'capture.rcs', reasonCode: 'otp_or_bank', seen: 1, dropped: 1, sent: 0 },
  ] });
  assert.deepEqual((await device()).capture_daily[today]['capture.rcs:otp_or_bank'], { seen: 5, dropped: 5, sent: 0 });
  assert.equal((await device(shopB)).capture_daily && Object.keys((await device(shopB)).capture_daily).length, 0, '다른 매장 기기는 그대로');
});

test('수집 진단: 동시 두 키도 둘 다 더한다, 100행까지·101행은 422, 범위 밖·없는 날짜는 422', async () => {
  const today = kstDay(0);
  const inc = { day: today, counts: [{ category: 'capture.share', reasonCode: 'sent', seen: 1, dropped: 0, sent: 1 }] };
  await Promise.all([call('POST', 'diagnostics', inc), call('POST', 'diagnostics', inc)]);
  assert.deepEqual((await device()).capture_daily[today]['capture.share:sent'], { seen: 2, dropped: 0, sent: 2 });
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ category: 'capture.bulk', reasonCode: `r${i}`, seen: 1, dropped: 0, sent: 1 }));
  assert.equal((await call('POST', 'diagnostics', { day: today, counts: rows(100) })).status, 204);
  assert.equal((await call('POST', 'diagnostics', { day: today, counts: rows(101) })).status, 422);
  const old = await call('POST', 'diagnostics', { day: kstDay(-15), counts: [{ category: 'a', reasonCode: 'b', seen: 1, dropped: 0, sent: 1 }] });
  assert.deepEqual([old.status, old.body.details.fields], [422, [{ field: 'day', code: 'OUT_OF_RANGE' }]]);
  const bad = await call('POST', 'diagnostics', { day: '2026-02-31', counts: [{ category: 'a', reasonCode: 'b', seen: 1, dropped: 0, sent: 1 }] });
  assert.deepEqual([bad.status, bad.body.details.fields], [422, [{ field: 'day', code: 'INVALID' }]]);
  assert.equal((await call('POST', 'diagnostics', { day: today, counts: [{ category: '수집', reasonCode: 'b', seen: 1, dropped: 0, sent: 1 }] })).status, 422);
  assert.equal((await call('POST', 'diagnostics', { day: today, counts: [] })).status, 422);
});

test('달력 날짜 검사: 없는 날·평년 2월 29일은 아니고, 윤년 2월 29일은 맞다', () => {
  assert.equal(isCalendarDay('2026-02-31'), false);
  assert.equal(isCalendarDay('2026-02-29'), false);
  assert.equal(isCalendarDay('2028-02-29'), true);
  assert.equal(isCalendarDay('2026-12-17'), true);
  assert.equal(isCalendarDay('2026-1-7'), false);
});

test('정책: 서버 설정에서 읽고, 매장 스위치는 적힌 매장만 켜진다', async () => {
  const res = await call('GET', 'policy');
  assert.deepEqual(res.body, {
    minSupportedVersion: '2.6.0', rcsStoreReadEnabled: false, overlayShadowEnabled: false,
    latest: { version: '2.6.3', versionCode: 26, sha256: 'a'.repeat(64), downloadUrl: 'https://example.test/bv-2.6.3.apk' },
  });
  assert.deepEqual((await call('GET', 'policy', undefined, { accept: ENVELOPE })).body.data.policy.minSupportedVersion, '2.6.0');
  const listed = appPolicy(shopA, { BV_APP_RCS_READ_SHOPS: `${shopB}, ${shopA.toUpperCase()}`, BV_APP_LATEST_URL: 'http://plain.test/x.apk' });
  assert.deepEqual(listed, { minSupportedVersion: '0.0.0', latest: null, rcsStoreReadEnabled: true, overlayShadowEnabled: false });
});
