require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { writeCards } = require('../dist/agent/card-writer.js');

// M11 통화 합의 바로 반영(#297 4절, 067). 매장·손님·번호·대본은 합성, 모델은 가짜.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const customer = randomUUID();
const KNOWN = '01055600001';
const STRANGER = '01055600009';
const DAY = 86_400_000;
const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(Date.now() + DAY));
const at15 = new Date(`${tomorrow}T15:00:00+09:00`);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 바로 반영 매장')", [shop]);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 단골', $3, 'web_manual')", [customer, shop, KNOWN]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
  await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = true, require_staff_selection = false WHERE id = $1', [shop]);
});

/** 받아쓰기가 끝난 통화 한 건을 넣고 판정 작업자를 한 번 돌린다. */
async function judgeCall({ phone = KNOWN, agreement = 'agreed', minutesAgo = 3, confidence = 0.95 } = {}) {
  const { rows: [{ id }] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms, direction, capture_path, transcript, transcript_confidence, status)
    VALUES ($1, $2, 'call', now() - make_interval(mins => $4), $3, 'recordings/synthetic/a', 60000, 'inbound', 'recording', '손님: 내일 3시 돼요?\n원장: 네 내일 3시로 잡아 드릴게요.', $5, 'transcribed') RETURNING id`,
  [shop, randomUUID(), phone, minutesAgo, confidence]);
  // "내일"은 통화 시각 기준이다 — 한국 자정 무렵에 돌면 30분 전 통화의 내일이 지금의 내일과 다르다(CI 15시 UTC = 0시 KST).
  const callTomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(Date.now() - minutesAgo * 60_000 + DAY));
  const action = { key: 'a1', kind: 'booking_create', summary: '통화로 내일 3시 예약', nameHint: null, whenText: '내일 3시', date: callTomorrow,
    time: '15:00', durationMin: null, menuHint: null, target: null, refersTo: null, agreement };
  const llm = { complete: async (request) => ({ text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'closed', actions: [action] }),
    model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null }) };
  assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
  return id;
}
const appointments = () => admin.query(`SELECT id, customer_id, start_at, created_source, auto_applied_contact_id, auto_applied_at IS NOT NULL AS auto,
  round(extract(epoch FROM revertible_until - auto_applied_at) / 3600)::int AS window_hours FROM crm.appointment WHERE shop_id = $1 ORDER BY created_at`, [shop]).then((r) => r.rows);
const cards = () => admin.query("SELECT kind FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending'", [shop]).then((r) => r.rows.map((c) => c.kind));
/** 바로 반영 기록(#327 리뷰): [결과, 이유, 대상 예약]. */
const autoEvents = () => admin.query(`SELECT result_code, reason_code, target_id FROM crm.event_log
  WHERE shop_id = $1 AND event_type = 'appointment.auto_applied' ORDER BY recorded_at`, [shop]).then((r) => r.rows.map((e) => [e.result_code, e.reason_code, e.target_id]));
const contact = (id) => admin.query('SELECT status, purge_due_at FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);

describe('통화 합의 바로 반영', () => {
  it('스위치 켜짐·번호로 고객 한 명·확정·내일 빈 시각 → 카드 없이 예약(출처 call, 24시간 되돌리기), 확정 문자 없음', async () => {
    const id = await judgeCall();
    const [made] = await appointments();
    assert.deepEqual([made.customer_id, made.start_at.toISOString(), made.created_source, made.auto_applied_contact_id, made.auto],
      [customer, at15.toISOString(), 'call', id, true]);
    assert.equal(made.window_hours, 24);
    assert.deepEqual(await cards(), []);
    assert.deepEqual([(await contact(id)).status, (await contact(id)).purge_due_at], ['structured', null]);
    const { rows: sms } = await admin.query("SELECT kind FROM crm.sms_messages WHERE shop_id = $1 AND kind <> 'pre_visit_auto'", [shop]);
    assert.deepEqual(sms, [], '확정 문자는 보내지 않는다');
    assert.deepEqual(await autoEvents(), [['applied', null, made.id]], '넣은 예약을 기록에 남긴다');
    const { rows: [judgment] } = await admin.query(`SELECT previous.event_type FROM crm.event_log applied
      JOIN crm.event_log previous ON previous.shop_id = applied.shop_id AND previous.id = applied.causation_id
      WHERE applied.shop_id = $1 AND applied.event_type = 'appointment.auto_applied'`, [shop]);
    assert.equal(judgment?.event_type, 'judgment.completed');
  });

  it('스위치가 꺼져 있으면 지금처럼 등록 카드', async () => {
    await admin.query('UPDATE crm.shop SET call_agreed_auto_apply = false WHERE id = $1', [shop]);
    await judgeCall();
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']]);
    assert.deepEqual(await autoEvents(), [['skipped', 'switch_off', null]], '꺼져 있어도 판정 이유는 남긴다');
  });

  it('같은 시각에 다른 예약이 있으면 카드(겹침은 원장이 본다)', async () => {
    await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source) VALUES ($1, $2, $3, 60, 'web_manual')`, [shop, customer, at15]);
    await judgeCall();
    assert.deepEqual([(await appointments()).length, await cards()], [1, ['booking_registration']]);
    assert.deepEqual(await autoEvents(), [['skipped', 'slot_warning', null]]);
  });

  it('늦게 판정된 통화(끝나고 15분 넘음)·앱 시계가 빠른 통화는 카드로 내린다(ADR-0002 개정, #327 리뷰)', async () => {
    await judgeCall({ minutesAgo: 30 });
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '30분 전 통화');
    await admin.query('DELETE FROM crm.action_cards WHERE shop_id = $1', [shop]);
    await judgeCall({ minutesAgo: -5 });
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '받은 시각보다 5분 뒤로 적힌 통화');
    assert.deepEqual((await autoEvents()).map(([result, reason]) => [result, reason]), [['skipped', 'delayed'], ['skipped', 'clock_skew']]);
  });

  it('신뢰도를 주지 않는 공급자(null)는 구조 조건만 맞으면 바로 반영(#187 C)', async () => {
    const id = await judgeCall({ confidence: null });
    const [made] = await appointments();
    assert.deepEqual([made.auto_applied_contact_id, made.auto, await cards()], [id, true, []]);
    assert.deepEqual(await autoEvents(), [['applied', null, made.id]]);
  });

  it('신뢰도를 주는 공급자에서 기준(0.9) 미만이면 예약 없이 등록 카드(#187 C)', async () => {
    await judgeCall({ confidence: 0.5 });
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '기준 미만');
    assert.deepEqual((await autoEvents()).map(([result, reason]) => [result, reason]), [['skipped', 'low_confidence']]);
  });

  it('명단에 없는 번호·합의 전·담당자 필수 매장은 카드', async () => {
    const clear = () => admin.query('DELETE FROM crm.action_cards WHERE shop_id = $1', [shop]);
    await judgeCall({ phone: STRANGER });
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '명단에 없는 번호');
    await clear();
    await judgeCall({ agreement: 'requested' });
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '합의 전');
    await clear();
    await admin.query('UPDATE crm.shop SET require_staff_selection = true WHERE id = $1', [shop]);
    await judgeCall();
    assert.deepEqual([(await appointments()).length, await cards()], [0, ['booking_registration']], '담당자 필수');
    assert.deepEqual((await autoEvents()).map(([result, reason]) => [result, reason]),
      [['skipped', 'customer_not_matched'], ['skipped', 'not_agreed'], ['skipped', 'staff_required']], '카드로 내린 이유');
  });
});
