const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

// A1 shop:open 인자 처리(#190 리뷰). pnpm은 `shop:open -- --name …`의 `--`를 node까지 넘긴다.
// DB 주소를 비워 두면 인자 검사를 통과한 뒤 "DATABASE_PROVISION_URL" 안내에서 멈춘다 — 그 지점까지 오는지만 본다.
const cli = path.join(__dirname, '..', 'db', 'open-shop.cjs');
const env = { ...process.env };
delete env.DATABASE_PROVISION_URL;
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

test('--name·--reissue는 앞에 -- 가 있든 없든 인자 검사를 통과한다', () => {
  for (const args of [
    ['--name', 'A1 합성 매장'], ['--', '--name', 'A1 합성 매장'],
    ['--reissue', '00000000-0000-4000-8000-000000000000'], ['--', '--reissue', '00000000-0000-4000-8000-000000000000'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Set DATABASE_PROVISION_URL first/, args.join(' '));
  }
});

test('둘 다 주거나 둘 다 없거나 모르는 인자면 DB에 가기 전에 멈춘다', () => {
  for (const args of [[], ['--name', 'x', '--reissue', 'y'], ['--', '--'], ['--shop', 'x']]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.doesNotMatch(result.stderr, /DATABASE_PROVISION_URL/, args.join(' '));
  }
});
