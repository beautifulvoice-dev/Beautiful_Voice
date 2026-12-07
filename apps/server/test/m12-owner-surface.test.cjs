// M12-F3(설계 22 D8): 가드가 인증 종류(ownerSurface)를 남기고, @ManualSource()가 손 입력 출처로 바꾼다. DB 없이 가짜 DB로 본다.
// 쿠키 = web_manual, 앱 Bearer = app_manual, 옛 주소(쿠키만) = web_manual, 가드가 값을 안 남겼으면 오류(조용히 web_manual 금지).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { ROUTE_ARGS_METADATA } = require('@nestjs/common/constants');
const {
  ManualSource, manualSourceOf, OwnerSessionGuard, OwnerShopAliasGuard, OwnerShopGuard,
} = require('../dist/common/owner-shop.guard.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');

const SECRET = 'cd'.repeat(32);
const [userId, shopId] = [randomUUID(), randomUUID()];
const database = { findOwnerShop: async () => shopId, ownerConsentAccepted: async () => true };
const key = Buffer.from(SECRET, 'hex');
const cookie = () => ({ cookie: 'bv_session=' + signCookie(key, 'owner-session', `${userId}:${shopId}`, 60) });
const bearer = () => ({ authorization: 'Bearer ' + signCookie(key, APP_SESSION_PURPOSE, `${userId}:${shopId}`, 60) });
const contextOf = (request) => ({ switchToHttp: () => ({ getRequest: () => request }) });

async function surfaceOf(Guard, headers, params) {
  const request = { headers, headersDistinct: {}, params };
  assert.equal(await new Guard(database).canActivate(contextOf(request)), true);
  return manualSourceOf(request);
}

test('가드가 남긴 인증 종류로 손 입력 출처가 정해진다', async (t) => {
  const env = {
    KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
    KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
    BV_OWNER_CONSENT_VERSION: 'test-v1', BV_OWNER_CONSENT_TEXT: 'Synthetic consent',
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  assert.equal(await surfaceOf(OwnerSessionGuard, cookie()), 'web_manual');
  assert.equal(await surfaceOf(OwnerSessionGuard, bearer()), 'app_manual');
  assert.equal(await surfaceOf(OwnerShopAliasGuard, cookie(), {}), 'web_manual', '세션 주소 쿠키');
  assert.equal(await surfaceOf(OwnerShopAliasGuard, bearer(), {}), 'app_manual', '세션 주소 Bearer');
  assert.equal(await surfaceOf(OwnerShopAliasGuard, cookie(), { shopId }), 'web_manual', '옛 주소');
  assert.equal(await surfaceOf(OwnerShopGuard, cookie(), { shopId }), 'web_manual', '옛 주소 전용 가드');
});

test('가드가 인증 종류를 남기지 않았으면 @ManualSource()는 web_manual을 고르지 않고 오류를 던진다', () => {
  assert.throws(() => manualSourceOf({}), /ownerSurface missing/);

  // 데코레이터에 실제로 묶인 함수도 같은 규칙인지 본다.
  class Probe { create() {} }
  ManualSource()(Probe.prototype, 'create', 0);
  const [{ factory }] = Object.values(Reflect.getMetadata(ROUTE_ARGS_METADATA, Probe, 'create'));
  assert.equal(factory(undefined, contextOf({ ownerSurface: 'app' })), 'app_manual');
  assert.equal(factory(undefined, contextOf({ ownerSurface: 'web' })), 'web_manual');
  assert.throws(() => factory(undefined, contextOf({})), /ownerSurface missing/);
});
