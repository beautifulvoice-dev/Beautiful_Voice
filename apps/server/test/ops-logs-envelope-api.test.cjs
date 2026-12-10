// 운영 trace 조회(GET /api/ops/logs)의 공통 응답(success·data·error) — Nest 앱 + 가짜 감독 DB(실제 PostgreSQL 없음).
// Accept에 공통 응답 미디어 타입을 넣으면 성공은 data.events, 실패는 error로 감싸고, 아니면 지금 모양 그대로다.
// 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { ActionTraceController } = require('../dist/common/action-trace.controller.js');

const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const TOKEN = 'ops-envelope-token-'.padEnd(40, 'x');
const shopId = randomUUID();
const traceId = randomUUID();
const eventId = randomUUID();
const event = {
  event_id: eventId, causation_id: null, event_type: 'contact.received', result_code: 'stored',
  recorded_at: '2026-12-09T01:00:00.000Z', actor: 'system', channel: 'sms', target_kind: 'contact', target_id: traceId,
  contact_id: traceId, before_ref: null, after_ref: null, reason_code: null, rule_version: null, elapsed_ms: null,
};
let rows = [event];
const saved = { token: process.env.BV_OPS_LOG_TOKEN, url: process.env.DATABASE_SUPERVISION_URL };
let app;
let base;

// 조회 SELECT는 rows, 감사 INSERT·set_config는 빈 결과를 돌려준다.
const fakeDatabase = {
  async withSupervisor(run) {
    return run({ query: async (sql) => ({ rows: /SELECT id AS event_id/.test(sql) ? rows : [] }) });
  },
};

before(async () => {
  process.env.BV_OPS_LOG_TOKEN = TOKEN;
  process.env.DATABASE_SUPERVISION_URL = 'fixture';
  class TestModule {}
  Module({ controllers: [ActionTraceController], providers: [{ provide: DatabaseService, useValue: fakeDatabase }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  for (const [key, value] of [['BV_OPS_LOG_TOKEN', saved.token], ['DATABASE_SUPERVISION_URL', saved.url]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function call({ envelope = true, token = TOKEN, query = { tool: 'trace', shop_id: shopId, trace_id: traceId } } = {}) {
  const headers = { Accept: envelope ? ENVELOPE : 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/api/ops/logs?${new URLSearchParams(query)}`, { headers });
  return { status: res.status, type: res.headers.get('content-type')?.split(';')[0], vary: res.headers.get('vary'), body: await res.json() };
}

test('공통 응답을 고르면 성공은 data.events로 감싸고, 주소에 있는 trace_id는 되풀이하지 않는다', async () => {
  rows = [event];
  const res = await call();
  assert.equal(res.status, 200);
  assert.equal(res.type, ENVELOPE);
  assert.match(res.vary ?? '', /Accept/);
  assert.deepEqual(res.body, { success: true, data: { events: [event] }, error: null });
});

test('고르지 않으면 지금 모양({trace_id, events}) 그대로다', async () => {
  rows = [event];
  const res = await call({ envelope: false });
  assert.equal(res.status, 200);
  assert.equal(res.type, 'application/json');
  assert.deepEqual(res.body, { trace_id: traceId, events: [event] });
});

test('실패도 공통 응답이면 {success:false, data:null, error}이고 HTTP 상태는 같다', async () => {
  rows = [];
  const cases = [
    [{ token: 'wrong-token'.padEnd(40, 'y') }, 401, 'UNAUTHENTICATED'],
    [{ query: { tool: 'trace', shop_id: 'not-a-uuid', trace_id: traceId } }, 422, 'VALIDATION_FAILED'],
    [{}, 404, 'NOT_FOUND'],
  ];
  for (const [options, status, code] of cases) {
    const wrapped = await call(options);
    assert.equal(wrapped.status, status, code);
    assert.equal(wrapped.type, ENVELOPE, code);
    assert.equal(wrapped.body.success, false);
    assert.equal(wrapped.body.data, null);
    assert.equal(wrapped.body.error.code, code);
    assert.equal(typeof wrapped.body.error.message, 'string');

    const plain = await call({ ...options, envelope: false });
    assert.equal(plain.status, status, code);
    assert.equal(plain.body.code, code);
    assert.equal(plain.body.success, undefined);
  }
});
