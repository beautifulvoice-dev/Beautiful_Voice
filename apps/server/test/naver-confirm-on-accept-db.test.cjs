require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { chromium } = require('playwright-core');
const { DatabaseService } = require('../dist/database.service.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { releaseHeldConfirmations } = require('../dist/naver/naver-confirm.js');
const { startFakeAdmin } = require('../dist/naver/fake-admin.js');
const { runNaverOnce } = require('../dist/naver/naver-runner.js');

// 네이버 예약 요청 카드 수락 → 요청 확정 작업 + 확정 문자 보류(ST-M9-11, 3-3-R1, D-127). 합성 매장·손님·번호만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
const on = randomUUID(); // 가상 화면에 연결된 매장
const off = randomUUID(); // 네이버 연결이 없는 매장
const shops = [on, off];
let day = 3;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name, owner_contact_phone) SELECT id, '합성 확정 매장', '01000000000' FROM unnest($1::uuid[]) id", [shops]);
  await admin.query(`INSERT INTO crm.naver_connection (shop_id, status, write_mode, consent_version, consented_at, state_ref, state_saved_at, connected_at)
    VALUES ($1, 'connected', 'test_account', $2, now(), 'fake-admin', now(), now())`, [on, 'c'.repeat(64)]);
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

/** 네이버 알림에서 온 등록 카드. 손님 번호는 원장이 고른 기존 고객에서 온다. */
async function card({ shop = on, tail = '새로운 예약이 접수되었습니다. 예약번호 SYN-1001', receivedAgoMin = 0 } = {}) {
  day += 1;
  const at = new Date(Date.now() + day * 86_400_000 + 9 * 3_600_000);
  const [y, m, d] = [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()];
  const startAt = new Date(Date.UTC(y, m - 1, d, 6, 0)).toISOString();
  const { rows: [contact] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label)
    VALUES ($1, $2, 'naver', now() - make_interval(mins => $4), $3, '네이버 예약') RETURNING id, occurred_at`,
  [shop, randomUUID(), `합성요청님, 커트, ${y}.${m}.${d}. 오후 3:00, ${tail}`, receivedAgoMin]);
  const phone = `0100000${String(3000 + day)}`;
  const { rows: [customer] } = await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성요청', $2, 'web_manual') RETURNING id", [shop, phone]);
  const { id } = await db.withShop(shop, (tx) => createHomeCard(tx, shop, { contactId: contact.id, payload: {
    kind: 'booking_registration', summary: '네이버 예약', receivedAt: new Date().toISOString(), customerName: '합성요청', customerPhone: null,
    startAt, durationMin: null, menuId: null, menuText: null, menuCheck: false, timeCheck: null } }));
  return { id, startAt, customerId: customer.id, shop, occurredAt: contact.occurred_at };
}
const body = (c, changes = {}) => ({ cardVersion: 1, changes: { customerId: c.customerId, ...changes }, clearedBlanks: ['menu'], acceptSurface: 'web' });
function accept(c, changes) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(k, v) { this.headers[k] = v; } };
  return service.accept(db, c.shop, c.id, { method: 'POST', url: `/api/actions/${c.id}/accept`, headers: { 'idempotency-key': randomUUID() }, body: body(c, changes), ownerSurface: 'web' }, response);
}
const jobs = async (shop, target) => (await admin.query('SELECT * FROM crm.naver_job WHERE shop_id = $1 AND target_id = $2', [shop, target])).rows;
const sms = async (target) => (await admin.query("SELECT status FROM crm.sms_messages WHERE appointment_id = $1 AND kind = 'booking_confirmed'", [target])).rows;
const finish = (job, status) => admin.query(status === 'succeeded'
  ? "UPDATE crm.naver_job SET status = 'running', lease_until = now() + interval '1 minute' WHERE id = $1"
  : "UPDATE crm.naver_job SET status = 'failed', reason_code = 'target_not_found', finished_at = now() WHERE id = $1", [job.id])
  .then(() => status === 'succeeded' && admin.query("UPDATE crm.naver_job SET status = 'succeeded', result_code = 'applied', lease_until = NULL, finished_at = now() WHERE id = $1", [job.id]));

/** 실행기가 쓰는 두 역할: 매장 범위는 bv_app, 훑기는 bv_system. */
const both = {
  withShop: (shop, run) => db.withShop(shop, run),
  async withSystem(run) {
    await admin.query('BEGIN');
    try { await admin.query('SET LOCAL ROLE bv_system'); const r = await run(admin); await admin.query('COMMIT'); return r; } catch (e) { await admin.query('ROLLBACK'); throw e; }
  },
};

test('요청 카드 수락: 확정 작업 하나, 문자는 네이버 확정이 성공한 뒤 한 통', async () => {
  const c = await card();
  const result = await accept(c);
  assert.equal(result.confirmationSms.willSend, true);
  const [job, ...rest] = await jobs(on, result.appointmentId);
  assert.equal(rest.length, 0);
  assert.deepEqual([job.kind, job.status, job.naver_booking_ref, job.source_card_id, job.slot_start_at.toISOString()], ['confirm_request', 'queued', 'SYN-1001', c.id, c.startAt]);
  assert.equal(job.deadline_at.getTime() - c.occurredAt.getTime(), 4 * 60_000);
  assert.deepEqual(await sms(result.appointmentId), [], '확정 전에는 문자가 없다');
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), [], '작업이 끝나기 전에는 불러도 보내지 않는다');
  await finish(job, 'succeeded');
  await releaseHeldConfirmations(both);
  await releaseHeldConfirmations(both);
  assert.equal((await sms(result.appointmentId)).length, 1);
});

test('네이버 확정이 실패하면 문자는 나가지 않는다(D-127)', async () => {
  const result = await accept(await card());
  const [job] = await jobs(on, result.appointmentId);
  await finish(job, 'failed');
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), []);
});

test('문자를 잡다가 한 번 실패해도(DB 끊김·재시작) 다음 차례에 한 통 잡는다(#386 리뷰)', async (t) => {
  const result = await accept(await card());
  const [job] = await jobs(on, result.appointmentId);
  await finish(job, 'succeeded');
  t.mock.method(console, 'error', () => {});
  // 문자를 넣은 뒤 커밋 전에 끊긴 경우: 문자도 표시 지우기도 되돌려진다.
  const broken = { ...both, withShop: (shop, run) => db.withShop(shop, async (client) => {
    const value = await run(client);
    if (value === undefined) throw new Error('합성 끊김');
    return value;
  }) };
  assert.equal(await releaseHeldConfirmations(broken), 1);
  assert.deepEqual(await sms(result.appointmentId), []);
  assert.equal(await releaseHeldConfirmations(both), 0);
  assert.equal((await sms(result.appointmentId)).length, 1);
  const { rows: [{ held }] } = await admin.query("SELECT payload ? 'heldConfirmation' AS held FROM crm.action_cards WHERE id = $1", [job.source_card_id]);
  assert.equal(held, false);
});

test('하루가 지난 확정은 뒤늦게 문자를 보내지 않는다', async () => {
  const result = await accept(await card());
  const [job] = await jobs(on, result.appointmentId);
  await finish(job, 'succeeded');
  await admin.query("UPDATE crm.naver_job SET finished_at = now() - interval '25 hours' WHERE id = $1", [job.id]);
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), []);
});

test('확정 전에 예약이 취소됐으면 성공해도 문자를 잡지 않는다', async () => {
  const result = await accept(await card());
  const [job] = await jobs(on, result.appointmentId);
  await finish(job, 'succeeded');
  await admin.query("UPDATE crm.appointment SET status = 'cancelled' WHERE id = $1", [result.appointmentId]);
  await releaseHeldConfirmations(both);
  assert.deepEqual(await sms(result.appointmentId), []);
});

test('늦게 수락해도 1분은 남겨 한 번 해 본다', async () => {
  const result = await accept(await card({ receivedAgoMin: 30 }));
  const [job] = await jobs(on, result.appointmentId);
  const left = job.deadline_at.getTime() - job.requested_at.getTime();
  assert.ok(left > 50_000 && left <= 60_000, String(left));
});

test('확정 작업을 넣지 않는 경우는 지금처럼 문자를 바로 잡는다', async (t) => {
  await t.test('네이버가 이미 확정한 알림(3-3-R1)', async () => {
    const result = await accept(await card({ tail: '새로운 예약이 확정되었습니다.' }));
    assert.deepEqual(await jobs(on, result.appointmentId), []);
    assert.equal((await sms(result.appointmentId)).length, 1);
  });
  await t.test('네이버 연결이 없는 매장(실제 매장, D-180)', async () => {
    const result = await accept(await card({ shop: off }));
    assert.deepEqual(await jobs(off, result.appointmentId), []);
    assert.equal((await sms(result.appointmentId)).length, 1);
  });
  await t.test('live 매장 — 처리할 실행기가 아직 없다', async () => {
    await admin.query("UPDATE crm.naver_connection SET write_mode = 'live' WHERE shop_id = $1", [on]);
    try {
      const result = await accept(await card());
      assert.deepEqual(await jobs(on, result.appointmentId), []);
      assert.equal((await sms(result.appointmentId)).length, 1);
    } finally {
      await admin.query("UPDATE crm.naver_connection SET write_mode = 'test_account' WHERE shop_id = $1", [on]);
    }
  });
  await t.test('원장이 시각을 고쳐 수락', async () => {
    const c = await card();
    const result = await accept(c, { startAt: new Date(Date.parse(c.startAt) + 2 * 3_600_000).toISOString() });
    assert.deepEqual(await jobs(on, result.appointmentId), []);
  });
});

test('미리 보기는 작업도 문자도 남기지 않는다', async () => {
  const c = await card();
  const before = (await admin.query('SELECT count(*)::int AS n FROM crm.naver_job WHERE shop_id = $1', [on])).rows[0].n;
  const preview = await service.preview(db, on, c.id, { cardVersion: 1, changes: { customerId: c.customerId } });
  assert.equal(preview.confirmationSms.willSend, true);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM crm.naver_job WHERE shop_id = $1', [on])).rows[0].n, before);
});

const chromePath = process.env.BV_CHROME_PATH || '/usr/bin/google-chrome';
test('끝까지: 수락 → 실행기가 가상 화면에서 확정 → 확정 문자', { skip: existsSync(chromePath) ? false : `Chrome 없음(${chromePath})` }, async () => {
  const c = await card();
  const kst = new Date(Date.parse(c.startAt) + 9 * 3_600_000).toISOString();
  const fake = await startFakeAdmin();
  const browser = await chromium.launch({ executablePath: chromePath, args: ['--no-sandbox'] });
  try {
    await fetch(`${fake.url}/api/request?ref=SYN-1001&date=${kst.slice(0, 10)}&time=15:00`, { method: 'POST' });
    const result = await accept(c);
    const port = { async openPage() { const context = await browser.newContext(); return { page: await context.newPage(), close: () => context.close() }; } };
    const status = async () => (await jobs(on, result.appointmentId))[0].status;
    for (let i = 0; i < 10 && await status() === 'queued'; i += 1) {
      await runNaverOnce(both, port, { adminBaseUrl: fake.url });
    }
    assert.equal(await status(), 'succeeded');
    assert.equal(fake.bookings[0].status, '확정');
    await releaseHeldConfirmations(both);
    assert.equal((await sms(result.appointmentId)).length, 1);
  } finally {
    await browser.close();
    fake.server.close();
  }
});
