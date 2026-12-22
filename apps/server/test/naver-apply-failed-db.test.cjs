require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { createHomeCard, listHomeCards } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { dismiss } = require('../dist/actions/completion-dismiss.service.js');
const { flagFailedConfirmations, releaseHeldConfirmations } = require('../dist/naver/naver-confirm.js');

// "네이버 반영 실패" 후속 조치 카드. 합성 매장·손님·번호만.
// D-179: 연결 없음·쓰기 꺼짐(·live, D-180) 매장에서 네이버 요청 카드를 수락 → 확정 문자 보류 + 카드 한 장.
// D-178: 시험 계정 매장에서 실행기의 요청 확정이 실패·막힘 → 카드 한 장, 요청 카드의 보류 문자를 카드로 옮김.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const on = randomUUID(); // 시험 계정(실행기가 처리)
const none = randomUUID(); // 연결 없음(실제 매장)
const off = randomUUID(); // 쓰기 꺼짐
const live = randomUUID(); // 실매장 쓰기 — 12/28·파일럿은 실행기 없음
const shops = [on, none, off, live];
let day = 3;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) SELECT id, '합성 반영 매장', '01000000000' FROM unnest($1::uuid[]) id", [shops]);
  await admin.query(`INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at)
    SELECT s, 'connected', m, $3, now(), 'fake-admin', now(), now() FROM unnest($1::uuid[], $2::text[]) AS t(s, m)`,
  [[on, off, live], ['test_account', 'off', 'live'], 'c'.repeat(64)]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'naver_job', 'naver_connection', 'action_cards', 'appointment', 'inbound_contact', 'customer']) {
      await admin.query(`DELETE FROM crm.${t} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

/** 네이버 예약 요청 알림(오후 3시)에서 온 등록 카드. */
async function card(shop = on) {
  day += 1;
  const at = new Date(Date.now() + day * 86_400_000 + 9 * 3_600_000);
  const [y, m, d] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()];
  const startAt = new Date(Date.UTC(y, m - 1, d, 6, 0)).toISOString();
  const { rows: [contact] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label)
    VALUES ($1, $2, 'naver', now(), $3, '네이버 예약') RETURNING id`,
  [shop, randomUUID(), `합성요청님, 커트, ${y}.${m}.${d}. 오후 3:00, 새로운 예약이 접수되었습니다. 예약번호 SYN-3001`]);
  const { rows: [customer] } = await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성요청', $2, 'web_manual') RETURNING id",
    [shop, `0100000${String(7000 + day)}`]);
  const { id } = await db.withShop(shop, (tx) => createHomeCard(tx, shop, { contactId: contact.id, payload: {
    kind: 'booking_registration', summary: '네이버 예약', receivedAt: new Date().toISOString(), customerName: '합성요청', customerPhone: null,
    startAt, durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null } }));
  return { id, startAt, customerId: customer.id, shop };
}
const response = () => ({ headers: {}, status(code) { this.statusCode = code; }, setHeader(k, v) { this.headers[k] = v; } });
const post = (cardId, action, body, key = randomUUID()) => ({ method: 'POST', url: `/api/actions/${cardId}/${action}`, headers: { 'idempotency-key': key }, body, ownerSurface: 'web' });
function accept(c, changes = {}) {
  return service.accept(db, c.shop, c.id, post(c.id, 'accept', { cardVersion: 1, changes: { customerId: c.customerId, ...changes }, clearedBlanks: ['menu'], acceptSurface: 'web' }), response());
}
const confirm = (shop, f, key) => service.accept(db, shop, f.id, post(f.id, 'accept', { cardVersion: f.cardVersion, changes: {}, acceptSurface: 'web' }, key), response());
const sms = async (appointmentId) => (await admin.query("SELECT status FROM crm.sms_messages WHERE appointment_id = $1 AND kind = 'booking_confirmed'", [appointmentId])).rows;
const jobs = async (appointmentId) => (await admin.query('SELECT * FROM crm.naver_job WHERE target_id = $1', [appointmentId])).rows;
const followUps = async (shop, appointmentId) => (await db.withShop(shop, (tx) => listHomeCards(tx, shop, null, 100)))
  .filter((c) => c.kind === 'follow_up' && c.appointment.id === appointmentId);
const allFollowUps = async (appointmentId) => (await admin.query("SELECT * FROM crm.action_cards WHERE kind = 'follow_up' AND payload->>'appointmentId' = $1", [appointmentId])).rows;
const held = async (cardId) => (await admin.query("SELECT payload ? 'heldConfirmation' AS held FROM crm.action_cards WHERE id = $1", [cardId])).rows[0].held;

/** 실행기가 쓰는 두 역할: 매장 범위는 bv_app, 훑기는 bv_system. */
const both = {
  withShop: (shop, run) => db.withShop(shop, run),
  async withSystem(run) {
    await admin.query('BEGIN');
    try { await admin.query('SET LOCAL ROLE bv_system'); const r = await run(admin); await admin.query('COMMIT'); return r; } catch (e) { await admin.query('ROLLBACK'); throw e; }
  },
};
const run = (job) => admin.query("UPDATE crm.naver_job SET status = 'running', lease_until = now() + interval '1 minute' WHERE id = $1", [job.id]);
const fail = async (job) => {
  await run(job);
  await admin.query("UPDATE crm.naver_job SET status = 'failed', reason_code = 'attempts_exhausted', lease_until = NULL, finished_at = now() WHERE id = $1", [job.id]);
};

test('D-179: 연결 없음·쓰기 꺼짐·live 매장에서 수락 → 작업·문자 없음, "네이버 반영 실패" 카드 한 장', async (t) => {
  for (const [name, shop] of [['연결 없음', none], ['쓰기 꺼짐', off], ['live', live]]) {
    await t.test(name, async () => {
      const c = await card(shop);
      const result = await accept(c);
      assert.deepEqual(result.confirmationSms, { willSend: false, reason: 'naver_apply_failed', scheduledAt: null });
      assert.deepEqual(await jobs(result.appointmentId), []);
      assert.deepEqual(await sms(result.appointmentId), [], '확정 문자는 보류');
      const cards = await followUps(shop, result.appointmentId);
      assert.equal(cards.length, 1);
      const [f] = cards;
      assert.deepEqual([f.reason, f.requestedStartAt, f.appointment.startAt, f.customer.name, f.smsHeld],
        ['naver_apply_failed', c.startAt, c.startAt, '합성요청', true]);
    });
  }
});

test('D-179: 시각을 고친 수락도 문자 보류 + 카드 한 장(시각 맞추기 안내)', async () => {
  const c = await card(off);
  const result = await accept(c, { startAt: new Date(Date.parse(c.startAt) + 2 * 3_600_000).toISOString() });
  assert.equal(result.confirmationSms.willSend, false);
  assert.deepEqual(await sms(result.appointmentId), []);
  const cards = await followUps(off, result.appointmentId);
  assert.deepEqual(cards.map((f) => f.reason), ['naver_time_mismatch']);
});

test('D-179: [네이버에서 확정했어요]는 한 통(다른 키로 또 눌러도), [치우기]는 문자 없음', async () => {
  const a = await accept(await card(none));
  const [fa] = await followUps(none, a.appointmentId);
  const key = randomUUID();
  const first = await confirm(none, fa, key);
  assert.deepEqual([first.kind, first.outcome, first.confirmationSms.willSend], ['follow_up', 'accepted', true]);
  assert.deepEqual(await confirm(none, fa, key), first);
  await assert.rejects(confirm(none, fa), { code: 'INVALID_TRANSITION' });
  assert.equal((await sms(a.appointmentId)).length, 1);

  const b = await accept(await card(none));
  const [fb] = await followUps(none, b.appointmentId);
  assert.equal((await dismiss(db, none, fb.id, post(fb.id, 'dismiss', { mode: 'soft', cardVersion: fb.cardVersion }), response())).status, 'dismissing');
  assert.deepEqual(await sms(b.appointmentId), []);
});

test('D-179: 다른 매장은 카드를 보지도 누르지도 못한다', async () => {
  const a = await accept(await card(off));
  const [f] = await followUps(off, a.appointmentId);
  assert.deepEqual(await followUps(none, a.appointmentId), []);
  await assert.rejects(confirm(none, f), { status: 404 });
  assert.deepEqual(await sms(a.appointmentId), []);
});

test('D-178: 실행기 확정 실패 → 카드 한 장(두 번 훑어도), 보류 문자는 카드로 옮겨 다시 풀리지 않는다', async () => {
  const c = await card(on);
  const result = await accept(c);
  const [job] = await jobs(result.appointmentId);
  assert.equal(await held(c.id), true);
  assert.equal(await flagFailedConfirmations(both), 0);
  assert.deepEqual(await followUps(on, result.appointmentId), [], '작업이 아직 끝나지 않았다');

  await fail(job);
  assert.equal(await flagFailedConfirmations(both), 0);
  assert.equal(await flagFailedConfirmations(both), 0);
  const cards = await followUps(on, result.appointmentId);
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].reason, cards[0].smsHeld, cards[0].requestedStartAt], ['naver_apply_failed', true, c.startAt]);
  assert.equal(await held(c.id), false, '요청 카드의 보류는 카드로 옮겼다');
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), []);

  await confirm(on, cards[0]);
  assert.equal((await sms(result.appointmentId)).length, 1);
});

test('D-178: 막힘(벽) 뒤 다시 로그인해 확정이 성공해도 문자는 카드에서만 한 통', async () => {
  const c = await card(on);
  const result = await accept(c);
  const [job] = await jobs(result.appointmentId);
  await run(job);
  await admin.query("UPDATE crm.naver_job SET status = 'blocked', reason_code = 'wall_login', lease_until = NULL WHERE id = $1", [job.id]);
  await flagFailedConfirmations(both);
  const [f] = await followUps(on, result.appointmentId);
  assert.equal(f.reason, 'naver_apply_failed');
  // 다시 로그인한 뒤 같은 작업이 성공해도 요청 카드에는 보류가 없어 실행기는 풀지 않는다.
  await admin.query("UPDATE crm.naver_job SET status = 'queued', reason_code = NULL WHERE id = $1", [job.id]);
  await run(job);
  await admin.query("UPDATE crm.naver_job SET status = 'succeeded', result_code = 'applied', lease_until = NULL, finished_at = now() WHERE id = $1", [job.id]);
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), []);
  await confirm(on, f);
  assert.equal((await sms(result.appointmentId)).length, 1);
});

test('D-178: 치운 카드는 다시 생기지 않고, 확정 문자를 끈 수락도 카드는 뜬다(문자 없음)', async () => {
  const c = await card(on);
  const result = await accept(c, { sendConfirmation: false });
  const [job] = await jobs(result.appointmentId);
  await fail(job);
  await flagFailedConfirmations(both);
  const [f] = await followUps(on, result.appointmentId);
  assert.equal(f.smsHeld, false);
  await dismiss(db, on, f.id, post(f.id, 'dismiss', { mode: 'soft', cardVersion: f.cardVersion }), response());
  await flagFailedConfirmations(both);
  assert.equal((await allFollowUps(result.appointmentId)).length, 1);
  assert.deepEqual(await sms(result.appointmentId), []);
});

test('D-178: 다시 로그인을 기다리다 4분 기한이 지난 대기 작업도 카드가 된다', async () => {
  const result = await accept(await card(on));
  const [job] = await jobs(result.appointmentId);
  await flagFailedConfirmations(both);
  assert.deepEqual(await followUps(on, result.appointmentId), []);
  await admin.query("UPDATE crm.naver_job SET deadline_at = now() - interval '1 second' WHERE id = $1", [job.id]);
  await flagFailedConfirmations(both);
  assert.equal((await followUps(on, result.appointmentId)).length, 1);
});
