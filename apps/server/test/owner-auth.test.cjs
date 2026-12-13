require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Controller, Get, Module, Req, UseGuards } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { OwnerSessionGuard } = require('../dist/common/owner-shop.guard.js');
const { OwnerAuthController } = require('../dist/owner-auth.controller.js');
const { APP_SESSION_PURPOSE, verifyCookie, signCookie } = require('../dist/owner-session.js');

test('browser login issues a session and only authorizes the current shop', async (t) => {
  const userId = randomUUID();
  const shopId = randomUUID();
  const otherShop = randomUUID();
  const shop = { id: shopId, name: 'Synthetic shop' };
  let isOwner = true;
  let membership = shopId;
  let kakaoCalls = 0;
  const accepted = new Map();
  let shopReads = 0;
  const browserFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url) => {
    kakaoCalls++;
    if (url === 'https://kauth.kakao.com/oauth/token') return Response.json({ access_token: 'test-token' });
    assert.equal(url, 'https://kapi.kakao.com/v2/user/me');
    return Response.json({ id: 12345 });
  });
  const sessions = new Map();
  const database = {
    async findKakaoOwner(id) {
      assert.equal(id, '12345');
      return isOwner ? { shopId, userId } : null;
    },
    async findOwnerShop(id) {
      assert.equal(id, userId);
      return membership;
    },
    async ownerConsentAccepted(id, version) {
      return accepted.get(id)?.version === version;
    },
    async recordOwnerConsent(id, consent) {
      accepted.set(id, consent);
    },
    // S03 DB 세션을 메모리로 흉내 낸다. 실제 해시·RLS·만료는 s03-owner-sessions-db 테스트가 본다.
    async createOwnerSession(owner, surface) {
      const token = randomBytes(32).toString('base64url');
      const session = { ...owner, surface, sessionId: randomUUID(), revoked: false };
      sessions.set(token, session);
      return { token, sessionId: session.sessionId, expiresAt: new Date() };
    },
    async resolveOwnerSession(token, surface) {
      const session = sessions.get(token);
      if (!session || session.revoked || session.surface !== surface || membership !== session.shopId) return null;
      return { sessionId: session.sessionId, userId: session.userId, shopId: session.shopId, surface: session.surface };
    },
    async revokeOwnerSession(shop, id) {
      const session = [...sessions.values()].find((s) => s.shopId === shop && s.sessionId === id && !s.revoked);
      if (session) session.revoked = true;
      return Boolean(session);
    },
    async revokeShopOwnerSessions(shop) {
      const live = [...sessions.values()].filter((s) => s.shopId === shop && !s.revoked);
      for (const session of live) session.revoked = true;
      return live.length;
    },
    async withShop(id, run) {
      assert.equal(id, shopId);
      shopReads++;
      return run({
        async query(_sql, parameters) {
          assert.deepEqual(parameters, [shopId]);
          return { rows: [shop] };
        },
      });
    },
  };
  const settings = {
    NODE_ENV: 'production',
    KAKAO_CLIENT_ID: 'test-app',
    KAKAO_CLIENT_SECRET: 'test-secret',
    KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback',
    BV_SESSION_SECRET: 'ab'.repeat(32),
    BV_OWNER_CONSENT_VERSION: 'test-v1',
    BV_OWNER_CONSENT_TEXT: 'Synthetic consent',
  };
  const originalEnv = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  class SessionProbe {
    read(request) {
      return request.ownerSession;
    }
  }
  const probe = Object.getOwnPropertyDescriptor(SessionProbe.prototype, 'read');
  Controller('api/session-probe')(SessionProbe);
  UseGuards(OwnerSessionGuard)(SessionProbe);
  Get()(SessionProbe.prototype, 'read', probe);
  Req()(SessionProbe.prototype, 'read', 0);
  class TestModule {}
  Module({ controllers: [OwnerAuthController, SessionProbe], providers: [{ provide: DatabaseService, useValue: database }] })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  function request(path, cookie) {
    return browserFetch(base + path, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  }
  // 공통 응답(success·data·error)을 고르는 요청. 상태·미디어 타입·본문을 함께 돌려준다.
  const ENVELOPE_TYPE = 'application/vnd.beautifulvoice.envelope+json';
  async function enveloped(path, headers = {}, init = {}) {
    const res = await browserFetch(base + path, { ...init, headers: { Accept: ENVELOPE_TYPE, ...headers } });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type')?.split(';')[0] ?? null, body: text ? JSON.parse(text) : null };
  }
  const start = await request('/api/auth/kakao/start');
  assert.equal(start.status, 302);
  assert.equal(start.headers.get('cache-control'), 'no-store');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  assert.ok(state);
  const [stateHeader] = start.headers.getSetCookie();
  assert.match(stateHeader, /HttpOnly; SameSite=Lax; Secure/);
  const stateCookie = stateHeader.split(';')[0];
  const callback = '/api/auth/kakao/callback?code=test-code&state=';
  // 콜백·시작은 브라우저가 직접 여는 주소라, 거절은 JSON 대신 로그인 화면(/login?error=<코드>)으로 돌려보낸다(#191 리뷰).
  const toLogin = (res, code) => assert.deepEqual([res.status, res.headers.get('location')], [302, `/login?error=${code}`]);
  const wrongState = await request(callback + 'wrong', stateCookie);
  toLogin(wrongState, 'UNAUTHENTICATED');
  assert.match(wrongState.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(kakaoCalls, 0);
  toLogin(await request(callback + state), 'UNAUTHENTICATED');

  isOwner = false;
  const unknownOwner = await request(callback + state, stateCookie);
  toLogin(unknownOwner, 'OWNER_NOT_REGISTERED');
  assert.deepEqual(unknownOwner.headers.getSetCookie().map((c) => c.split('=')[0]), ['bv_oauth_state'], '세션 쿠키 없음');
  isOwner = true;
  const login = await request(callback + state, stateCookie);
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/');
  assert.equal(login.headers.get('referrer-policy'), 'no-referrer');
  const [cleared, issued] = login.headers.getSetCookie();
  assert.match(cleared, /^bv_oauth_state=; Max-Age=0/);
  assert.match(issued, /^bv_session=.+Max-Age=2592000; Path=\/api; HttpOnly; SameSite=Lax; Secure$/);
  const sessionCookie = issued.split(';')[0];
  const key = Buffer.from(settings.BV_SESSION_SECRET, 'hex');
  // 예전 서명 앱 토큰. 이 서버는 운영 설정이라 받지 않는다(ST-M2-34). 앱 토큰은 DB 세션(appAuth)을 쓴다.
  const legacyBearer = seconds => 'Bearer ' + signCookie(key, APP_SESSION_PURPOSE, `${userId}:${shopId}`, seconds);
  const liveApp = await database.createOwnerSession({ userId, shopId }, 'app');
  const appAuth = 'Bearer ' + liveApp.token;
  const sessionProbe = headers => browserFetch(base + '/api/session-probe', { headers });
  assert.match(sessionCookie, /^bv_session=[A-Za-z0-9_-]{43}$/, '쿠키에는 랜덤 토큰만 있다(S03 DB 세션)');
  const tampered = sessionCookie.slice(0, -1) + (sessionCookie.endsWith('x') ? 'y' : 'x');

  assert.equal((await request('/api/auth/session', tampered)).status, 401);
  const tamperedEnvelope = await enveloped('/api/auth/session', { Cookie: tampered });
  assert.deepEqual([tamperedEnvelope.status, tamperedEnvelope.type, tamperedEnvelope.body.success, tamperedEnvelope.body.data, tamperedEnvelope.body.error.code],
    [401, ENVELOPE_TYPE, false, null, 'UNAUTHENTICATED'], '세션 확인 실패도 공통 응답이면 감싼다');
  assert.equal((await request('/api/shop')).status, 401);
  const session = await request('/api/auth/session', sessionCookie);
  assert.equal(session.status, 200);
  const pending = await session.json();
  assert.equal(pending.shopId, shopId);
  assert.equal(pending.consent.text, 'Synthetic consent');
  const pendingEnvelope = await enveloped('/api/auth/session', { Cookie: sessionCookie });
  assert.deepEqual([pendingEnvelope.status, pendingEnvelope.type], [200, ENVELOPE_TYPE]);
  assert.deepEqual(pendingEnvelope.body, { success: true, data: { session: pending }, error: null }, '세션은 data.session');
  assert.equal((await request('/api/shop', sessionCookie)).status, 403);
  assert.equal((await sessionProbe({ Authorization: appAuth })).status, 403);
  const accept = (version, origin) => browserFetch(base + '/api/auth/consent', {
    method: 'POST',
    headers: { Cookie: sessionCookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version }),
  });
  assert.equal((await accept(pending.consent.version, 'https://other.test')).status, 403);
  assert.equal((await accept('old', 'https://example.test')).status, 409);
  const consentBody = (version) => ({ method: 'POST', body: JSON.stringify({ version }) });
  const changed = await enveloped('/api/auth/consent',
    { Cookie: sessionCookie, Origin: 'https://example.test', 'Content-Type': 'application/json' }, consentBody('old'));
  assert.deepEqual([changed.status, changed.type, changed.body.success, changed.body.error.code], [409, ENVELOPE_TYPE, false, 'OWNER_CONSENT_CHANGED']);
  const foreign = await enveloped('/api/auth/consent',
    { Cookie: sessionCookie, Origin: 'https://other.test', 'Content-Type': 'application/json' }, consentBody(pending.consent.version));
  assert.deepEqual([foreign.status, foreign.body.success, foreign.body.error.code], [403, false, 'INVALID_ORIGIN']);
  assert.equal(accepted.size, 0);
  delete process.env.BV_OWNER_CONSENT_VERSION;
  delete process.env.BV_OWNER_CONSENT_TEXT;
  try {
    toLogin(await request('/api/auth/kakao/start'), 'AUTH_UNAVAILABLE');
    toLogin(await request(callback + state, stateCookie), 'AUTH_UNAVAILABLE');
    assert.equal((await request('/api/auth/session', sessionCookie)).status, 503);
    assert.equal((await request('/api/shop', sessionCookie)).status, 503);
    assert.equal((await accept(pending.consent.version, 'https://example.test')).status, 503);
    assert.equal(accepted.size, 0);
  } finally {
    process.env.BV_OWNER_CONSENT_VERSION = settings.BV_OWNER_CONSENT_VERSION;
    process.env.BV_OWNER_CONSENT_TEXT = settings.BV_OWNER_CONSENT_TEXT;
  }
  const recorded = await enveloped('/api/auth/consent',
    { Cookie: sessionCookie, Origin: 'https://example.test', 'Content-Type': 'application/json' }, consentBody(pending.consent.version));
  assert.deepEqual([recorded.status, recorded.body], [204, null], '본문 없는 성공은 공통 응답을 골라도 204 그대로');
  assert.equal((await accept(pending.consent.version, 'https://example.test')).status, 204, '다시 보내도 204(이미 동의)');
  assert.deepEqual(accepted.get(userId), pending.consent);
  assert.deepEqual(await (await request('/api/auth/session', sessionCookie)).json(), { shopId });
  assert.deepEqual((await enveloped('/api/auth/session', { Cookie: sessionCookie })).body, { success: true, data: { session: { shopId } }, error: null });
  for (const headers of [
    { Cookie: sessionCookie },
    { Authorization: appAuth, 'X-Shop-Id': otherShop },
  ]) {
    const result = await sessionProbe(headers);
    assert.equal(result.status, 200);
    const identity = await result.json();
    assert.deepEqual([identity.userId, identity.shopId], [userId, shopId]);
  }
  assert.equal((await sessionProbe({ Authorization: 'Bearer ' + 'A'.repeat(43), Cookie: sessionCookie })).status, 401);
  assert.equal((await sessionProbe({ Authorization: 'Bearer ' + sessionCookie.slice('bv_session='.length) })).status, 401);
  assert.equal((await sessionProbe({ Cookie: 'bv_session=' + liveApp.token })).status, 401);
  // 옛 주소 GET /api/shops/{shopId}는 없앴다 — 매장은 세션 주소로만 읽는다(ADR-0009).
  assert.equal((await request('/api/shops/' + shopId, sessionCookie)).status, 404);
  assert.equal(shopReads, 0);
  // 세션 주소 GET /api/shop: 웹 쿠키·앱 Bearer 모두 세션의 매장을 준다. 공통 응답은 data.shop.
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const currentShop = (headers) => browserFetch(base + '/api/shop', { headers });
  const allowed = await currentShop({ Cookie: sessionCookie });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), shop);
  // 앱이 다른 매장 id를 보내도 세션의 매장만 준다.
  assert.deepEqual(await (await currentShop({ Authorization: appAuth, 'X-Shop-Id': otherShop })).json(), shop);
  const wrapped = await currentShop({ Authorization: appAuth, Accept: ENVELOPE });
  assert.equal(wrapped.status, 200);
  assert.equal(wrapped.headers.get('content-type').split(';')[0], ENVELOPE);
  assert.equal(wrapped.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await wrapped.json(), { success: true, data: { shop }, error: null });
  const anonymous = await currentShop({ Accept: ENVELOPE });
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), {
    success: false, data: null, error: { code: 'UNAUTHENTICATED', message: '다시 로그인해 주세요.', details: {} },
  });
  // S03 DB 세션: 앱 토큰으로 동의 조회(D-131), 로그아웃은 이 기기만(D-140), 모두 로그아웃은 웹·앱 전부(ST-M2-34).
  const app1 = await database.createOwnerSession({ userId, shopId }, 'app');
  const app2 = await database.createOwnerSession({ userId, shopId }, 'app');
  const bearerOf = (session) => ({ Authorization: 'Bearer ' + session.token });
  assert.deepEqual(await (await browserFetch(base + '/api/auth/session', { headers: bearerOf(app1) })).json(), { shopId });
  assert.equal((await sessionProbe({ Cookie: 'bv_session=' + app1.token })).status, 401, '앱 토큰을 쿠키로 쓸 수 없다');
  const logout = (headers, body) => browserFetch(base + '/api/auth/logout', {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal((await logout(bearerOf(app2), { scope: 'all' })).status, 403, '모든 기기 로그아웃은 웹에서만(M2-R10)');
  assert.equal((await sessionProbe(bearerOf(app2))).status, 200);
  assert.equal((await logout({ Origin: 'https://other.test' })).status, 403, '쿠키 요청은 세션을 찾기 전에 출처부터 본다');
  const out1 = await logout(bearerOf(app1));
  assert.equal(out1.status, 200);
  assert.deepEqual(await out1.json(), { ok: true, revoked: 'current', revokedAll: false });
  assert.equal(out1.headers.get('set-cookie'), null, '앱 요청은 쿠키를 건드리지 않는다');
  assert.equal((await sessionProbe(bearerOf(app1))).status, 401);
  assert.equal((await sessionProbe(bearerOf(app2))).status, 200, '다른 기기는 그대로');
  assert.equal((await sessionProbe({ Cookie: sessionCookie })).status, 200);
  assert.deepEqual(await (await logout(bearerOf(app1))).json(), { ok: true, revoked: 'cookie_only', revokedAll: false }, '다시 보내도 같다');
  const logoutEnvelope = await logout({ ...bearerOf(app1), Accept: 'application/vnd.beautifulvoice.envelope+json' });
  assert.deepEqual(await logoutEnvelope.json(), { success: true, data: { session: { revoked: 'cookie_only', revokedAll: false } }, error: null }, '공통 응답(R4)');
  assert.equal((await logout({ Cookie: sessionCookie, Origin: 'https://other.test' }, { scope: 'all' })).status, 403);
  assert.equal((await sessionProbe(bearerOf(app2))).status, 200, '다른 출처의 요청은 아무것도 끊지 않는다');
  const outAll = await logout({ Cookie: sessionCookie, Origin: 'https://example.test' }, { revokeAll: true });
  assert.deepEqual(await outAll.json(), { ok: true, revoked: 'all', revokedAll: true });
  assert.match(outAll.headers.get('set-cookie'), /^bv_session=; Max-Age=0; Path=\/api; HttpOnly/);
  assert.equal((await sessionProbe({ Cookie: sessionCookie })).status, 401);
  assert.equal((await sessionProbe(bearerOf(app2))).status, 401);

  // 같은 브라우저에서 다시 로그인하면 그 브라우저의 이전 세션만 끊는다(D-140).
  const relogin = async (cookie) => (await request(callback + state, cookie)).headers.getSetCookie()[1].split(';')[0];
  const first = await relogin(stateCookie);
  const app3 = await database.createOwnerSession({ userId, shopId }, 'app');
  const second = await relogin(`${stateCookie}; ${first}`);
  assert.notEqual(second, first);
  assert.equal((await sessionProbe({ Cookie: first })).status, 401);
  assert.equal((await sessionProbe({ Cookie: second })).status, 200);
  assert.equal((await sessionProbe(bearerOf(app3))).status, 200, '다른 기기는 그대로');

  // 운영에서는 예전 서명 토큰을 받지 않는다 — 모든 기기 로그아웃으로 끊을 수 없기 때문(ST-M2-34).
  assert.equal((await sessionProbe({ Authorization: legacyBearer(60) })).status, 401);

  membership = otherShop;
  assert.equal((await request('/api/auth/session', sessionCookie)).status, 401);
  assert.equal((await sessionProbe({ Authorization: appAuth })).status, 401);
});

test('expired cookies or cookies signed for a different purpose do not open a session', () => {
  const key = Buffer.alloc(32, 5);
  assert.equal(verifyCookie(key, 'owner-session', signCookie(key, 'owner-session', 'test', -1)), null);
  assert.equal(verifyCookie(key, 'owner-session', signCookie(key, 'oauth-state', 'test', 10)), null);
});
