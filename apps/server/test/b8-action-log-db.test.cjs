require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { recordFlowEvent } = require('../dist/common/action-log.js');
const { ActionTraceController } = require('../dist/common/action-trace.controller.js');

// B8 행동 기록(M12-R11·R13): 행위자·채널·대상·전후 참조·근거·걸린 시간을 남기고, 받은 연락 하나의 흐름을 한 trace로 잇는다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;

before(async () => {
  await admin.connect();
  await database.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'B8 shop'), ($2, 'B8 other shop')", shops);
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['action_logs', 'shop_settings']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

const events = (traceId) => admin.query(`
  SELECT id, causation_id, event_type, result_code, actor, channel, target_kind, target_id, contact_id,
         before_ref, after_ref, reason_code, rule_version, elapsed_ms
  FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2 ORDER BY recorded_at, id`, [shop, traceId]).then((r) => r.rows);

test('문자 한 건 흐름의 사건 여섯이 같은 trace에 차례로 이어진다 (AC-M12-8)', async () => {
  const contactId = randomUUID();
  const cardId = randomUUID();
  const appointmentId = randomUUID();
  const smsId = randomUUID();
  await database.withShop(shop, async (tx) => {
    await recordFlowEvent(tx, shop, contactId, { eventType: 'contact.received', resultCode: 'stored' },
      { actor: 'system', channel: 'sms', target: { kind: 'contact', id: contactId }, contactId });
    await recordFlowEvent(tx, shop, contactId, { eventType: 'judgment.completed', resultCode: 'card' },
      { actor: 'agent', channel: 'sms', contactId, reasonCode: 'booking_request', ruleVersion: 'sms-judge-1', elapsedMs: 1800 });
    await recordFlowEvent(tx, shop, contactId, { eventType: 'card.created', resultCode: 'created' },
      { actor: 'system', channel: 'sms', target: { kind: 'action_card', id: cardId }, contactId, elapsedMs: 2400 });
    await recordFlowEvent(tx, shop, contactId, { eventType: 'card.accepted', resultCode: 'as_is' },
      { actor: 'owner', channel: 'sms', target: { kind: 'action_card', id: cardId }, contactId,
        before: { kind: 'action_card', id: cardId, version: 1 }, after: { kind: 'appointment', id: appointmentId, version: 1 } });
    await recordFlowEvent(tx, shop, contactId, { eventType: 'sms.queued', resultCode: 'queued' },
      { actor: 'system', channel: 'sms', target: { kind: 'sms_message', id: smsId }, contactId });
    await recordFlowEvent(tx, shop, contactId, { eventType: 'sms.result', resultCode: 'sent' },
      { actor: 'system', channel: 'sms', target: { kind: 'sms_message', id: smsId }, contactId });
  });

  const rows = await events(contactId);
  assert.deepEqual(rows.map((row) => row.event_type),
    ['contact.received', 'judgment.completed', 'card.created', 'card.accepted', 'sms.queued', 'sms.result']);
  assert.equal(rows[0].causation_id, null);
  for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].causation_id, rows[i - 1].id);
  assert.ok(rows.every((row) => row.contact_id === contactId && row.channel === 'sms'));
  assert.deepEqual(rows.map((row) => row.actor), ['system', 'agent', 'system', 'owner', 'system', 'system']);
  assert.equal(rows[1].reason_code, 'booking_request');
  assert.equal(rows[1].rule_version, 'sms-judge-1');
  assert.equal(rows[1].elapsed_ms, 1800);
  assert.deepEqual(rows[3].before_ref, { kind: 'action_card', id: cardId, version: 1 });
  assert.deepEqual(rows[3].after_ref, { kind: 'appointment', id: appointmentId, version: 1 });
});

test('전후 참조에는 종류·ID·버전만 들어간다 — 이름·번호·원문 칸은 DB가 거절한다 (ST-M12-18)', async () => {
  const traceId = randomUUID();
  await assert.rejects(admin.query(`
    INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, actor, before_ref)
    VALUES ($1, $2, 'card.accepted', 'as_is', 'owner', $3)`,
  [shop, traceId, { kind: 'customer', id: randomUUID(), name: 'Synthetic Name' }]), { code: '23514' });
  await assert.rejects(admin.query(`
    INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, actor, after_ref)
    VALUES ($1, $2, 'card.accepted', 'as_is', 'owner', '"010-0000-0000"')`, [shop, traceId]), { code: '23514' });
  // kind가 없거나 JSON null이면 IN 비교가 NULL이 되지만, 검사는 FALSE로 보고 거절한다(#185 리뷰).
  for (const ref of [{ id: randomUUID() }, { kind: null, id: randomUUID() }, { kind: 'customer', id: randomUUID(), version: null }, null]) {
    await assert.rejects(admin.query(`
      INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, actor, before_ref)
      VALUES ($1, $2, 'card.accepted', 'as_is', 'owner', $3::jsonb)`, [shop, traceId, JSON.stringify(ref)]), { code: '23514' },
    JSON.stringify(ref));
  }
});

test('근거는 짧은 코드만 받는다 — 자유 문장은 거절한다', async () => {
  const traceId = randomUUID();
  for (const reasonCode of ['내일 3시 예약해 주세요', 'has space', 'x'.repeat(65)]) {
    await assert.rejects(admin.query(`
      INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, actor, reason_code)
      VALUES ($1, $2, 'judgment.completed', 'card', 'agent', $3)`, [shop, traceId, reasonCode]), { code: '23514' });
  }
});

test('행위자·채널·대상 종류는 정해진 값만, 대상은 종류와 ID가 함께, 걸린 시간은 0 이상', async () => {
  const traceId = randomUUID();
  const insert = (columns, values) => admin.query(
    `INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code, ${columns.join(', ')})
     VALUES ($1, $2, 'card.created', 'created', ${columns.map((_, i) => `$${i + 3}`).join(', ')})`,
    [shop, traceId, ...values]);
  await assert.rejects(insert(['actor'], ['customer']), { code: '23514' });
  await assert.rejects(insert(['actor', 'channel'], ['system', 'email']), { code: '23514' });
  await assert.rejects(insert(['actor', 'target_kind'], ['system', 'action_card']), { code: '23514' });
  await assert.rejects(insert(['actor', 'target_kind', 'target_id'], ['system', 'invoice', randomUUID()]), { code: '23514' });
  await assert.rejects(insert(['actor', 'elapsed_ms'], ['system', -1]), { code: '23514' });
});

test('새 칸 없이 남기던 기존 사건은 그대로 들어간다', async () => {
  const traceId = randomUUID();
  await database.withShop(shop, (tx) => tx.query(
    "INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code) VALUES ($1, $2, 'follow_up_card', 'created')",
    [shop, traceId]));
  const [row] = await events(traceId);
  assert.equal(row.actor, null);
});

test('다른 매장 trace에는 남길 수 없다', async () => {
  await assert.rejects(database.withShop(shop, (tx) => recordFlowEvent(tx, otherShop, randomUUID(),
    { eventType: 'contact.received', resultCode: 'stored' }, { actor: 'system', channel: 'sms' })));
});

test('출처 열 값은 코드(SOURCE_CHANNELS)와 DB 도메인(crm.source_channel)이 같다', async () => {
  const { SOURCE_CHANNELS } = require('../dist/common/source-channel.js');
  for (const channel of SOURCE_CHANNELS) await admin.query('SELECT $1::crm.source_channel', [channel]);
  await assert.rejects(admin.query("SELECT 'email'::crm.source_channel"), { code: '23514' });
  const { rows: [{ definition }] } = await admin.query(`
    SELECT pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_type t ON t.oid = c.contypid
    WHERE t.typname = 'source_channel'`);
  assert.equal((definition.match(/'[a-z_]+'/g) ?? []).length, SOURCE_CHANNELS.length);
});

// 운영 조회 응답에 오는 칸. packages/contracts/ops-logs.openapi.yaml의 events 항목과 같아야 한다(contracts 테스트가 같은 목록을 본다).
const TRACE_EVENT_FIELDS = ['event_id', 'causation_id', 'event_type', 'result_code', 'recorded_at', 'actor', 'channel',
  'target_kind', 'target_id', 'contact_id', 'before_ref', 'after_ref', 'reason_code', 'rule_version', 'elapsed_ms'];

test('운영자가 흐름 중간에 trace를 조회해도 다음 업무 사건은 앞 업무 사건에 이어지고, 응답에 문맥·전후 참조가 온다', async (t) => {
  const token = 'b8-ops-token-'.padEnd(40, 'x');
  const saved = { token: process.env.BV_OPS_LOG_TOKEN, url: process.env.DATABASE_SUPERVISION_URL };
  process.env.BV_OPS_LOG_TOKEN = token;
  process.env.DATABASE_SUPERVISION_URL = 'fixture';
  t.after(() => {
    for (const [key, value] of [['BV_OPS_LOG_TOKEN', saved.token], ['DATABASE_SUPERVISION_URL', saved.url]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const controller = new ActionTraceController({
    async withSupervisor(run) {
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE bv_ops');
        const result = await run(admin);
        await admin.query('COMMIT');
        return result;
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    },
  });
  const req = { headers: { authorization: `Bearer ${token}` } };
  const contactId = randomUUID();
  const cardId = randomUUID();
  await database.withShop(shop, (tx) => recordFlowEvent(tx, shop, contactId, { eventType: 'contact.received', resultCode: 'stored' },
    { actor: 'system', channel: 'sms', target: { kind: 'contact', id: contactId }, contactId }));
  await controller.trace(req, 'trace', shop, contactId); // 사이에 운영 조회 감사 행이 하나 생긴다
  await database.withShop(shop, (tx) => recordFlowEvent(tx, shop, contactId, { eventType: 'card.accepted', resultCode: 'as_is' },
    { actor: 'owner', channel: 'sms', target: { kind: 'action_card', id: cardId }, contactId,
      before: { kind: 'action_card', id: cardId, version: 1 } }));

  const { events } = await controller.trace(req, 'trace', shop, contactId);
  assert.deepEqual(events.map((event) => event.event_type), ['contact.received', 'card.accepted']);
  assert.equal(events[1].causation_id, events[0].event_id, '감사 행이 아니라 앞 업무 사건에 잇는다');
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), [...TRACE_EVENT_FIELDS].sort());
  assert.equal(events[1].actor, 'owner');
  assert.deepEqual(events[1].before_ref, { kind: 'action_card', id: cardId, version: 1 });
  assert.equal(events[1].after_ref, null);
  const audits = await admin.query(
    "SELECT count(*)::int AS n FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2 AND event_type = 'ops.log_query'", [shop, contactId]);
  assert.equal(audits.rows[0].n, 2);
});
