// DB가 끊기거나 멈춰도 서버가 죽거나 끝없이 기다리지 않는지. 진짜 DB 대신 PostgreSQL 규약으로 답하는 가짜 서버를 쓴다.
require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Logger } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module.js');
const { DatabaseService } = require('../dist/database.service.js');

Logger.overrideLogger(false);

const packet = (type, body) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};

/** onQuery(sql, socket)가 'hang'이면 답하지 않는다. 그 밖에는 빈 결과로 답한다. */
async function fakePostgres(t, onQuery = () => undefined) {
  const startups = [];
  const queries = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let started = false;
    let rest = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rest = Buffer.concat([rest, chunk]);
      for (;;) {
        const offset = started ? 1 : 0;
        if (rest.length < offset + 4) return;
        const size = offset + rest.readInt32BE(offset);
        if (rest.length < size) return;
        const message = rest.subarray(0, size);
        rest = rest.subarray(size);
        if (!started) {
          started = true;
          const parts = message.subarray(8).toString().split('\0');
          startups.push(Object.fromEntries(Array.from({ length: Math.floor(parts.length / 2) }, (_, i) => [parts[2 * i], parts[2 * i + 1]])));
          socket.write(Buffer.concat([packet('R', Buffer.alloc(4)), packet('Z', Buffer.from('I'))]));
        } else if (message[0] === 0x51) { // 'Q' 단순 질의
          const sql = message.subarray(5, -1).toString();
          queries.push(sql);
          if (onQuery(sql, socket) !== 'hang') socket.write(Buffer.concat([packet('C', Buffer.from('SELECT 0\0')), packet('Z', Buffer.from('I'))]));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^DATABASE_/.test(key)) delete process.env[key];
  process.env.DATABASE_SYSTEM_URL = process.env.DATABASE_URL = `postgresql://x:x@127.0.0.1:${server.address().port}/x`;
  const db = new DatabaseService();
  for (const key of Object.keys(process.env)) if (/^DATABASE_/.test(key)) delete process.env[key];
  Object.assign(process.env, saved);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await db.onModuleDestroy();
    server.close();
  });
  return { db, startups, queries, sockets };
}

test('연결마다 문장 30초·트랜잭션 쉬기 60초 제한을 건다', async (t) => {
  const { db, startups } = await fakePostgres(t);
  await db.withSystem((client) => client.query('SELECT 1'));
  assert.equal(startups[0].statement_timeout, '30000');
  assert.equal(startups[0].idle_in_transaction_session_timeout, '60000');
});

test('트랜잭션 도중 연결이 끊겨도 프로세스가 죽지 않고, 그 일만 실패하고 다음 일은 새 연결로 된다', async (t) => {
  const { db, startups, sockets } = await fakePostgres(t);
  await assert.rejects(db.withSystem(async (client) => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50)); // 문장 사이(S3 저장 같은 바깥 일)에 끊긴 경우
    await client.query('SELECT 1');
  }));
  assert.equal(await db.withSystem(async () => 'ok'), 'ok');
  assert.equal(startups.length, 2, '끊긴 연결은 버린다');
});

test('답 없는 문장은 끊고, 그 연결에 ROLLBACK을 줄 세우지 않고 버린다', async (t) => {
  const { db, startups, queries } = await fakePostgres(t, (sql) => (sql === 'SELECT hang' ? 'hang' : undefined));
  await assert.rejects(db.withSystem((client) => client.query({ text: 'SELECT hang', query_timeout: 50 })), /Query read timeout/);
  assert.ok(!queries.includes('ROLLBACK'));
  await db.withSystem((client) => client.query('SELECT 1'));
  assert.equal(startups.length, 2);
});

test('보통 오류는 되돌리고 같은 연결을 다시 쓴다', async (t) => {
  const { db, startups, queries } = await fakePostgres(t);
  await assert.rejects(db.withSystem(async () => { throw new Error('업무 오류'); }), /업무 오류/);
  await db.withSystem((client) => client.query('SELECT 1'));
  assert.ok(queries.includes('ROLLBACK'));
  assert.equal(startups.length, 1);
});

test('/api/health/ready: DB가 답하면 200, 멈추면 2초 안에 503. /api/health는 DB와 상관없이 200', async (t) => {
  let hang = false;
  const { db } = await fakePostgres(t, () => (hang ? 'hang' : undefined));
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^DATABASE_/.test(key)) delete process.env[key];
  const app = await NestFactory.create(AppModule, { logger: false });
  Object.assign(process.env, saved);
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const get = async (path) => { const r = await fetch(url + path); return [r.status, await r.json()]; };
    assert.equal((await get('/api/health/ready'))[0], 503, 'DB 설정이 없으면 준비 안 됨');
    app.get(DatabaseService).ping = () => db.ping();
    assert.deepEqual(await get('/api/health/ready'), [200, { status: 'ok' }]);
    hang = true;
    const started = Date.now();
    const [status, body] = await get('/api/health/ready');
    assert.deepEqual([status, body.code], [503, 'DATABASE_UNAVAILABLE']);
    assert.ok(Date.now() - started < 2_900, '컨테이너 헬스 체크 제한(3초) 안');
    assert.deepEqual(await get('/api/health'), [200, { status: 'ok' }]);
  } finally {
    await app.close();
  }
});

test('멈춘 DB에 상태 확인을 여러 번 불러도 연결은 하나만 쓰고, 끝나면 버린다', async (t) => {
  const { db, startups, sockets } = await fakePostgres(t, () => 'hang');
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => db.ping()));
  assert.ok(results.every((result) => result.status === 'rejected'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(startups.length, 1);
  assert.equal(sockets.size, 0, '답 없는 연결을 풀에 남기지 않는다');
});

test('GET /api/health returns the shared health response', async () => {
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const response = await fetch((await app.getUrl()) + '/api/health');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  } finally {
    await app.close();
  }
});
