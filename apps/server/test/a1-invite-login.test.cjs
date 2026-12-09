require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { OwnerAuthController } = require('../dist/owner-auth.controller.js');
const { readCookie, STATE_COOKIE, SESSION_COOKIE } = require('../dist/owner-session.js');

// A1-2 초대 링크 로그인: /api/auth/kakao/start?invite=코드 → 카카오 → 콜백에서 초대를 쓰고 세션을 연다.
// 브라우저가 직접 여는 주소라, 거절하면 JSON 대신 /login?error=<코드>로 돌려보낸다(#191 리뷰).
const TOKEN = 'b'.repeat(43);
const settings = {
  NODE_ENV: 'production',
  KAKAO_CLIENT_ID: 'test-app',
  KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback',
  BV_SESSION_SECRET: 'cd'.repeat(32),
  BV_OWNER_CONSENT_VERSION: 'test-v1',
  BV_OWNER_CONSENT_TEXT: 'Synthetic consent',
};

function setup(t, redeem) {
  const saved = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.method(globalThis, 'fetch', async (url) => url === 'https://kauth.kakao.com/oauth/token'
    ? Response.json({ access_token: 'test-token' }) : Response.json({ id: 24680 }));
  const calls = { redeem: [], find: 0, sessions: [] };
  const controller = new OwnerAuthController({
    async redeemOwnerInvite(token, kakaoId) { calls.redeem.push([token, kakaoId]); return redeem(); },
    async findKakaoOwner() { calls.find += 1; return null; },
    async createOwnerSession(owner, surface) {
      const token = 's'.repeat(42) + calls.sessions.length;
      calls.sessions.push({ owner, surface, token });
      return { token, sessionId: randomUUID(), expiresAt: new Date() };
    },
  });
  return { controller, calls };
}

function fakeResponse() {
  const headers = {};
  return { headers, setHeader(name, value) { headers[name.toLowerCase()] = value; } };
}

async function login(controller, invite) {
  const started = fakeResponse();
  const { url } = await controller.start(started, invite);
  const state = new URL(url).searchParams.get('state');
  const cookie = started.headers['set-cookie'].split(';')[0];
  const done = fakeResponse();
  const redirect = (await controller.callback({ headers: { cookie } }, done, 'test-code', state))?.url ?? null;
  return { url, startCookie: started.headers['set-cookie'], done, redirect };
}

test('초대 링크로 시작하면 콜백에서 초대를 쓰고 세션을 연다', async (t) => {
  const userId = randomUUID();
  const shopId = randomUUID();
  const { controller, calls } = setup(t, () => ({ status: 'linked', owner: { userId, shopId } }));
  const { url, startCookie, done, redirect } = await login(controller, TOKEN);
  assert.equal(redirect, null, '성공하면 기본 이동(/)');
  assert.ok(!url.includes(TOKEN), '카카오로 가는 주소에 초대 코드가 없다');
  assert.ok(!startCookie.includes(TOKEN), '쿠키에는 서명된 값만 있다(원문 그대로 두지 않는다)');
  assert.deepEqual(calls.redeem, [[TOKEN, '24680']]);
  assert.equal(calls.find, 0);
  const session = readCookie([].concat(done.headers['set-cookie']).join('; '), SESSION_COOKIE);
  assert.deepEqual(calls.sessions, [{ owner: { userId, shopId }, surface: 'web', token: session }], '초대한 매장의 웹 세션 한 줄');
});

test('초대가 무효·만료·다른 매장 원장이면 각자 코드로 로그인 화면에 돌려보내고 세션을 열지 않는다', async (t) => {
  for (const [status, code] of [['invalid', 'OWNER_INVITE_INVALID'], ['expired', 'OWNER_INVITE_EXPIRED'], ['kakao_in_use', 'OWNER_ALREADY_REGISTERED']]) {
    const { controller } = setup(t, () => ({ status }));
    const { done, redirect } = await login(controller, TOKEN);
    assert.equal(redirect, `/login?error=${code}`, status);
    assert.ok(!redirect.includes(TOKEN), '돌려보내는 주소에 초대 코드가 없다');
    assert.equal(readCookie([].concat(done.headers['set-cookie']).join('; '), SESSION_COOKIE), '');
  }
});

test('초대 없이 시작하면 기존처럼 카카오 ID로 원장을 찾고, 형식이 틀린 초대는 카카오로 보내기 전에 거절한다', async (t) => {
  const { controller, calls } = setup(t, () => assert.fail('초대 없이 redeem을 부르면 안 된다'));
  const { redirect } = await login(controller, undefined);
  assert.equal(redirect, '/login?error=OWNER_NOT_REGISTERED');
  assert.equal(calls.find, 1);
  for (const bad of ['short', 'x'.repeat(44), 'a'.repeat(42) + '!', ['a', 'b']]) {
    const started = fakeResponse();
    assert.deepEqual(await controller.start(started, bad), { url: '/login?error=OWNER_INVITE_INVALID' });
    assert.equal(started.headers['set-cookie'], undefined, '카카오로 보내지 않는다');
  }
  assert.equal(STATE_COOKIE, 'bv_oauth_state');
});
