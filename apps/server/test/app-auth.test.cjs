require('reflect-metadata');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AppAuthController, PairingLimiter, clientAddress, parseSessionRequest } = require('../dist/app-auth/app-auth.controller.js');

// 앱 연결 코드 로그인(설계 35)의 DB 없는 부분: 틀린 코드 잠금, 접속 주소, 입력 형식, DB 전에 끝나는 거절.
const GOOD = { code: '12345678', installId: 'install-abcdef-123456', edition: 'full', appVersion: '2.6.2', versionCode: 25, osRelease: '14' };
const noDatabase = new Proxy({}, { get: () => () => assert.fail('DB를 부르면 안 된다') });

test('같은 접속 주소가 15분 안에 5번 틀리면 잠기고(429), 15분 뒤 풀린다 — 맞히면 센 것이 지워진다', () => {
  let now = 0;
  const limiter = new PairingLimiter(() => now);
  for (let i = 1; i <= 4; i += 1) assert.equal(limiter.fail('a').code, 'PAIRING_INVALID', `${i}번째`);
  assert.equal(limiter.locked('a'), false);
  assert.equal(limiter.fail('a').code, 'PAIRING_LOCKED', '5번째');
  assert.equal(limiter.locked('a'), true);
  assert.equal(limiter.locked('b'), false, '다른 주소는 따로 센다');
  now += 15 * 60 * 1000;
  assert.equal(limiter.locked('a'), false);
  assert.equal(limiter.fail('a').code, 'PAIRING_INVALID', '기한이 지나면 1부터');
  limiter.succeed('a');
  for (let i = 1; i <= 4; i += 1) limiter.fail('a');
  assert.equal(limiter.locked('a'), false, '맞힌 뒤 다시 4번은 잠기지 않는다');
});

test('접속 주소는 프록시가 붙인 맨 오른쪽 X-Forwarded-For — 왼쪽(손님이 꾸민 값)은 보지 않는다', () => {
  assert.equal(clientAddress({ headers: { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }, socket: { remoteAddress: '172.18.0.2' } }), '9.9.9.9');
  assert.equal(clientAddress({ headers: {}, socket: { remoteAddress: '172.18.0.2' } }), '172.18.0.2');
});

test('세션 요청 형식은 DB 검사(057)와 같게 먼저 본다 — 꼬리표 붙은 판·짧은 installId·모르는 판은 422', () => {
  assert.deepEqual(parseSessionRequest(GOOD), GOOD);
  assert.equal(parseSessionRequest({ ...GOOD, osRelease: undefined }).osRelease, null);
  for (const [field, value] of [['appVersion', '2.6.2-p1'], ['installId', 'short'], ['edition', 'web'], ['versionCode', 0],
    ['versionCode', 1.5], ['osRelease', ''], ['osRelease', 'x'.repeat(41)], ['code', 12345678]]) {
    assert.throws(() => parseSessionRequest({ ...GOOD, [field]: value }), (error) => {
      assert.equal(error.status, 422);
      assert.deepEqual(error.details.fields.map((f) => f.field), [field]);
      return true;
    }, `${field}=${value}`);
  }
  assert.throws(() => parseSessionRequest(null), { status: 422 });
});

test('8자리 숫자가 아닌 코드는 DB에 가지 않고 401이며 틀린 횟수에 들어간다', async () => {
  const controller = new AppAuthController(noDatabase);
  const request = { headers: { 'x-forwarded-for': '203.0.113.7' }, socket: {} };
  for (let i = 1; i <= 4; i += 1) {
    await assert.rejects(controller.createAppSession(request, { ...GOOD, code: 'abcd1234' }), { status: 401, code: 'PAIRING_INVALID' });
  }
  await assert.rejects(controller.createAppSession(request, { ...GOOD, code: '1234' }), { status: 429, code: 'PAIRING_LOCKED' });
  await assert.rejects(controller.createAppSession(request, GOOD), { status: 429 }, '잠긴 동안은 맞는 모양도 DB에 가지 않는다');
});

test('앱 Bearer로는 연결 코드를 만들 수 없다(403) — 잃어버린 폰으로 새 기기를 붙이지 못하게', async () => {
  const controller = new AppAuthController(noDatabase);
  await assert.rejects(controller.createPairingCode({ headers: { authorization: `Bearer ${'a'.repeat(43)}` } }), { status: 403, code: 'FORBIDDEN' });
  await assert.rejects(controller.listAppDevices({ headers: { authorization: `Bearer ${'a'.repeat(43)}` } }), { status: 403, code: 'FORBIDDEN' });
});
