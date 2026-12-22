require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { NaverWorker } = require('../dist/agent/naver-worker.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { listAutoApplied, undoAutoApplied } = require('../dist/auto-applied/auto-applied.service.js');

// #297 나4 최근 자동 반영 목록·24시간 되돌리기(AC-NAV-9, N-R8·D-162). 합성 매장·이름만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const worker = new NaverWorker(db, Buffer.alloc(32, 5));
const appointments = new AppointmentM1Service();

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 되돌리기 매장')", [shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const t of ['idempotency_key', 'sms_messages', 'event_log', 'action_cards', 'appointment', 'inbound_contact', 'customer']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});

function text(days, name, tail) {
  const d = new Date(Date.now() + days * 86_400_000);
  const k = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0) + 9 * 3_600_000);
  return `${name}님, 커트, ${k.getUTCFullYear()}.${k.getUTCMonth() + 1}.${k.getUTCDate()}. 오후 3:00, ${tail}`;
}
async function notify(raw) {
  await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label, status)
    VALUES ($1, $2, 'naver', now(), $3, '네이버 예약', 'received')`, [shop, randomUUID(), raw]);
  await worker.runShop(shop);
}
const list = (query = {}) => db.withShop(shop, (client) => listAutoApplied(client, shop, query));
function undo(id) {
  const response = { headers: {}, status(code) { this.statusCode = code; }, setHeader(name, value) { this.headers[name] = value; } };
  const request = { method: 'POST', url: `/api/undo/${id}`, headers: { 'idempotency-key': randomUUID() }, body: undefined, ownerSurface: 'app' };
  return undoAutoApplied(db, appointments, shop, id, request, response);
}

describe('최근 자동 반영·되돌리기', () => {
  let first;
  it('네이버 확정 자동 등록이 목록에 undoId·되돌리기 기한·손님 묻기 카드와 함께 나온다', async () => {
    await notify(text(3, '합성하나', '새로운 예약이 확정되었습니다.'));
    const page = await list();
    assert.equal(page.items.length, 1);
    first = page.items[0];
    assert.equal(first.kind, 'naver_confirmed');
    assert.equal(first.undoId, first.appointmentId);
    assert.equal(first.customerName, '합성하나');
    assert.equal(first.customerLinked, false);
    assert.ok(first.revertibleUntil && first.customerLinkCardId);
  });

  it('캘린더 opt-in만 고객 미연결 네이버 예약을 이름과 함께 조회한다', async () => {
    const id = first.appointmentId;
    const day = new Date(Date.parse(first.startAt) + 9 * 3_600_000).toISOString().slice(0, 10);
    const query = { from: day, to: day };
    const expected = { id, customerId: null, customerName: '합성하나' };
    await db.withShop(shop, async (client) => {
      assert.deepEqual((await appointments.list(client, shop, query)).data.appointments, []);
      await assert.rejects(appointments.findForCalendar(client, shop, id, undefined), (e) => e.status === 404);
      const { data: { appointments: listed } } = await appointments.list(client, shop, { ...query, includeUnlinked: 'true' });
      assert.equal(listed.length, 1);
      assert.deepEqual(pick(listed[0]), expected);
      assert.deepEqual(pick(await appointments.findForCalendar(client, shop, id, 'true')), expected);
    });
    const otherShop = randomUUID();
    await db.withShop(otherShop, async (client) => {
      assert.deepEqual((await appointments.list(client, otherShop, { ...query, includeUnlinked: 'true' })).data.appointments, []);
      await assert.rejects(appointments.findForCalendar(client, otherShop, id, 'true'), (e) => e.status === 404);
    });
    function pick({ id, customerId, customerName }) { return { id, customerId, customerName }; }
  });

  it('되돌리면 voided, naverStillBooked true, 손님 묻기 카드 닫힘. 다시 되돌리면 409 ALREADY_UNDONE', async () => {
    const result = await undo(first.undoId);
    assert.deepEqual(result, { undoId: first.undoId, outcome: 'undone', naverStillBooked: true });
    const { rows: [a] } = await admin.query('SELECT status FROM crm.appointment WHERE id = $1', [first.appointmentId]);
    assert.equal(a.status, 'voided');
    const { rows: [card] } = await admin.query('SELECT status, dismiss_reason FROM crm.action_cards WHERE id = $1', [first.customerLinkCardId]);
    assert.deepEqual([card.status, card.dismiss_reason], ['dismissed', 'reverted']);
    assert.equal((await list()).items[0].revertibleUntil, null);
    await assert.rejects(undo(first.undoId), (e) => e.status === 409 && e.details.reason === 'ALREADY_UNDONE');
  });

  it('24시간이 지나면 409 EXPIRED, 없는 id는 404', async () => {
    await notify(text(4, '합성두리', '새로운 예약이 확정되었습니다.'));
    const [second] = (await list()).items;
    await admin.query("UPDATE crm.appointment SET revertible_until = now() - interval '1 hour' WHERE id = $1", [second.appointmentId]);
    await assert.rejects(undo(second.undoId), (e) => e.status === 409 && e.details.reason === 'EXPIRED');
    await assert.rejects(undo(randomUUID()), (e) => e.status === 404);
  });

  it('네이버 취소 반영은 undoId 없는 줄로 나오고, 커서로 이어 읽는다', async () => {
    await notify(text(5, '합성세리', '새로운 예약이 확정되었습니다.'));
    await notify(text(5, '합성세리', '예약이 취소되었습니다.'));
    const page = await list({ limit: '1' });
    assert.equal(page.items[0].kind, 'naver_cancelled');
    assert.equal(page.items[0].undoId, null);
    assert.ok(page.nextCursor);
    const rest = await list({ cursor: page.nextCursor });
    assert.equal(rest.items.length, 3);
    await assert.rejects(list({ since: 'yesterday' }), (e) => e.status === 422);
  });

  // 신청 카드를 수락해 만든 예약: 고객에 바로 붙어 guest_name·naver_booking_key가 비어 있다. 시각은 text()와 같은 날 15:00.
  async function accepted(days, name) {
    const d = new Date(Date.now() + days * 86_400_000);
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0));
    const { rows: [customer] } = await admin.query("INSERT INTO crm.customer (shop_id, name, created_source) VALUES ($1, $2, 'web_manual') RETURNING id", [shop, name]);
    const { rows: [appointment] } = await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, cleanup_min, created_source)
      VALUES ($1, $2, $3, 60, 0, 'naver') RETURNING id`, [shop, customer.id, start]);
    return appointment.id;
  }
  const statusOf = async (id) => (await admin.query('SELECT status FROM crm.appointment WHERE id = $1', [id])).rows[0].status;
  const cardsOf = async (kind) => (await admin.query('SELECT payload, target_appointment_id FROM crm.action_cards WHERE shop_id = $1 AND kind = $2', [shop, kind])).rows;

  it('신청 카드를 수락해 고객에 붙은 네이버 예약도 같은 이름·시각 취소 알림으로 취소한다(리허설 F4)', async () => {
    const id = await accepted(7, '합성수락');
    await notify(text(7, '합성수락', '예약이 취소되었습니다.'));
    assert.equal(await statusOf(id), 'cancelled');
  });

  it('같은 이름·시각의 수락한 예약이 둘이면 취소하지 않고 둘을 후보로 취소 카드를 만든다(#383 리뷰)', async () => {
    const ids = [await accepted(9, '합성동명'), await accepted(9, '합성동명')];
    await notify(text(9, '합성동명', '예약이 취소되었습니다.'));
    for (const id of ids) assert.equal(await statusOf(id), 'scheduled');
    const cards = await cardsOf('booking_cancel');
    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].payload.candidates.map((c) => c.appointmentId).sort(), [...ids].sort());
  });

  it('수락한 예약의 변경 알림은 새 등록 카드가 아니라 그 예약의 변경 카드가 된다(#383 리뷰)', async () => {
    const id = await accepted(11, '합성변경');
    const before = (await cardsOf('booking_registration')).length;
    await notify(text(12, '합성변경', '예약이 변경되었습니다.'));
    const cards = await cardsOf('booking_change');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].target_appointment_id, id);
    assert.equal((await cardsOf('booking_registration')).length, before);
  });
});
