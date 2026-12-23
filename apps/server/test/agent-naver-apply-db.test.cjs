require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { NaverWorker } = require('../dist/agent/naver-worker.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { CustomerService } = require('../dist/customers/customer.service.js');
const { CustomerSmsSync } = require('../dist/customers/customer-sms-sync.js');
const { HomeCardAcceptService } = require('../dist/actions/accept/home-card-accept.service.js');
const { listHomeCards } = require('../dist/actions/home-cards.js');

// A8 네이버 알림 자동 등록(AC-NAV-1·3·8, N-R2·N-R3·N-R4·N-R6·N-R10·N-R11). 합성 매장·이름·시술만.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const worker = new NaverWorker(db, Buffer.alloc(32, 3));
let customer;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 네이버 매장')", [shop]);
  customer = (await admin.query("INSERT INTO crm.customer (shop_id, name, phone, created_source) VALUES ($1, '합성 기존손님', '01055500001', 'web_manual') RETURNING id", [shop])).rows[0].id;
});
/** 카드와 예약(딸린 문자 줄 포함)을 비운다. */
const clear = async () => {
  for (const t of ['sms_messages', 'action_cards', 'appointment']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
};
beforeEach(async () => {
  await clear();
  await admin.query('UPDATE crm.shop SET naver_confirmed_auto_apply = true WHERE id = $1', [shop]);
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

/** n일 뒤 15:00 KST(06:00Z). */
function slot(days) {
  const d = new Date(Date.now() + days * 86_400_000);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0));
  const k = new Date(start.getTime() + 9 * 3_600_000);
  const text = `${k.getUTCFullYear()}.${k.getUTCMonth() + 1}.${k.getUTCDate()}. 오후 3:00`;
  return { start, text, short: `${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일 오후 3:00` };
}
async function notify(text, label = '네이버 예약', at = new Date()) {
  const { rows: [{ id }] } = await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text, sender_label, status)
    VALUES ($1, $2, 'naver', $3, $4, $5, 'received') RETURNING id`, [shop, randomUUID(), at, text, label]);
  return id;
}
const contact = (id) => admin.query('SELECT status, filter_reason, purge_due_at FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);
const appts = () => admin.query("SELECT id, status, customer_id, guest_name, created_source, auto_applied_contact_id, revertible_until > now() AS revertible FROM crm.appointment WHERE shop_id = $1 AND created_source = 'naver'", [shop]).then((r) => r.rows);
const cards = (kind) => admin.query('SELECT id, status, dismiss_reason, appointment_id, payload FROM crm.action_cards WHERE shop_id = $1 AND kind = $2 ORDER BY created_at', [shop, kind]).then((r) => r.rows);
/** 신청 알림 → 등록 카드 → 원장 수락(번호는 비움). 수락으로 생긴 예약을 돌려준다. */
async function acceptRequest(name, s, changes = {}) {
  await notify(`${name}님, 커트, ${s.text}, 새로운 예약이 접수되었습니다.`, '예약신청');
  await worker.runShop(shop);
  const card = (await cards('booking_registration')).find((c) => c.status === 'pending');
  const service = new HomeCardAcceptService(new AppointmentM1Service(), new CustomerService(new CustomerSmsSync()));
  const response = { status() {}, setHeader() {} };
  const { appointmentId } = await service.accept(db, shop, card.id, { method: 'POST', url: `/api/actions/${card.id}/accept`, headers: { 'idempotency-key': randomUUID() },
    body: { cardVersion: 1, changes, clearedBlanks: changes.customerPhone ? ['menu'] : ['customerPhone', 'menu'], acceptSurface: 'app' }, ownerSurface: 'app' }, response);
  const appointment = (await appts()).find((a) => a.id === appointmentId);
  assert.deepEqual([appointment.status, appointment.guest_name], ['scheduled', null]);
  return appointmentId;
}

describe('네이버 알림 작업자', () => {
  it('확정 알림 → 고객 없이 이름만 가진 예약 + 손님 묻기 카드, 문자 없음, 모델 0', async () => {
    const s = slot(3);
    const id = await notify(`합성가나님, 젤네일, ${s.text}, 새로운 예약이 확정되었습니다.`);
    assert.equal(await worker.runShop(shop), 1);
    const [a] = await appts();
    assert.deepEqual({ ...a, id: undefined }, { id: undefined, status: 'scheduled', customer_id: null, guest_name: '합성가나', created_source: 'naver', auto_applied_contact_id: id, revertible: true });
    const [link] = await cards('customer_link');
    assert.equal(link.appointment_id, a.id);
    assert.equal((await contact(id)).status, 'structured');
    const { rows: sms } = await admin.query('SELECT 1 FROM crm.sms_messages WHERE shop_id = $1 AND appointment_id = $2', [shop, a.id]);
    assert.equal(sms.length, 0);
  });

  it('같은 확정이 앱 두 곳에서(이름 있는 것 + 이름 없는 것) 와도 예약은 한 건', async () => {
    const s = slot(4);
    // 받은 순서대로 처리한다 — 받은 시각이 같으면 ID 순이라 이름 없는 알림이 먼저 처리될 수 있어 시각을 벌린다.
    const ago = (seconds) => new Date(Date.now() - seconds * 1000);
    await notify(`합성다라님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`, '네이버 예약', ago(3));
    const second = await notify(`합성다라님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`, '네이버', ago(2));
    const nameless = await notify(`[예약확정] ${s.short} 커트`, '스마트플레이스', ago(1));
    await worker.runShop(shop);
    assert.equal((await appts()).length, 1);
    assert.equal((await contact(second)).filter_reason, 'naver_duplicate');
    assert.equal((await contact(nameless)).filter_reason, 'naver_duplicate');
  });

  it('대기 중인 같은 예약의 신청 카드는 대체(superseded)된다', async () => {
    const s = slot(5);
    await notify(`합성마바님, 젤네일, ${s.text}, 새로운 예약이 접수되었습니다.`, '예약신청');
    await worker.runShop(shop);
    const [request] = await cards('booking_registration');
    assert.equal(request.status, 'pending');
    await notify(`합성마바님, 젤네일, ${s.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    const [closed] = await cards('booking_registration');
    assert.deepEqual([closed.status, closed.dismiss_reason], ['dismissed', 'superseded']);
    assert.equal((await appts()).length, 1);
  });

  it('기존 예약과 겹치면 넣지 않고 등록 카드, 스위치를 끄면 카드', async () => {
    const s = slot(6);
    await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, start_at, duration_min, created_source) VALUES ($1, $2, $3, 60, 'web_manual')`, [shop, customer, s.start]);
    await notify(`합성사아님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts()).length, 0);
    assert.equal((await cards('booking_registration')).length, 1);

    const t = slot(7);
    await admin.query('UPDATE crm.shop SET naver_confirmed_auto_apply = false WHERE id = $1', [shop]);
    await notify(`합성자차님, 커트, ${t.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts()).length, 0);
    assert.equal((await cards('booking_registration')).length, 2);
  });

  it('스위치를 끄면 같은 확정이 이름 없는 것·있는 것으로 어느 순서로 와도 카드는 한 장(이름 있는 쪽)', async () => {
    await admin.query('UPDATE crm.shop SET naver_confirmed_auto_apply = false WHERE id = $1', [shop]);
    const ago = (seconds) => new Date(Date.now() - seconds * 1000);
    // 이름 없는 알림이 먼저: 이름 있는 알림이 그 카드를 대체한다.
    const s = slot(8);
    const first = await notify(`[예약확정] ${s.short} 커트`, '스마트플레이스', ago(4));
    await notify(`합성카타님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`, '네이버 예약', ago(3));
    await worker.runShop(shop);
    let open = (await cards('booking_registration')).filter((c) => c.status === 'pending');
    assert.deepEqual(open.map((c) => c.payload.customerName), ['합성카타']);
    assert.equal((await contact(first)).status, 'structured');
    // 이름 있는 알림이 먼저: 뒤에 온 이름 없는 알림은 중복이다.
    const t = slot(9);
    await notify(`합성파하님, 커트, ${t.text}, 새로운 예약이 확정되었습니다.`, '네이버 예약', ago(2));
    const late = await notify(`[예약확정] ${t.short} 커트`, '스마트플레이스', ago(1));
    await worker.runShop(shop);
    open = (await cards('booking_registration')).filter((c) => c.status === 'pending');
    assert.deepEqual(open.map((c) => c.payload.customerName), ['합성카타', '합성파하']);
    assert.equal((await contact(late)).filter_reason, 'naver_duplicate');
    assert.equal((await appts()).length, 0);
  });

  it('네이버 취소 알림은 대상이 하나면 수락 없이 취소', async () => {
    const s = slot(8);
    await notify(`합성카타님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    const id = await notify(`합성카타님, 커트, ${s.text}, 예약이 취소되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts())[0].status, 'cancelled');
    assert.equal((await contact(id)).status, 'structured');
  });

  it('신청 카드를 수락해 만든 예약도 네이버 취소 알림으로 취소하고, 같은 시각 다른 손님 예약은 그대로', async () => {
    const s = slot(10);
    const id = await acceptRequest('합성수락', s);
    const other = await acceptRequest('합성이웃', s);
    await notify(`합성수락님, 커트, ${s.text}, 예약이 취소되었습니다.`);
    await worker.runShop(shop);
    const status = Object.fromEntries((await appts()).map((a) => [a.id, a.status]));
    assert.deepEqual([status[id], status[other]], ['cancelled', 'scheduled']);
    assert.equal((await cards('booking_cancel')).length, 0);
  });

  it('이름을 고쳐 수락한 예약의 취소 알림은 자동으로 취소하지 않고 취소 카드', async () => {
    const s = slot(11);
    const id = await acceptRequest('합성별명', s, { customerName: '합성본명' });
    await notify(`합성별명님, 커트, ${s.text}, 예약이 취소되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts())[0].status, 'scheduled');
    assert.deepEqual((await cards('booking_cancel')).map((c) => c.payload.target.appointmentId), [id]);
  });

  it('수락한 예약의 변경 알림은 새 등록 카드가 아니라 그 예약의 변경 카드', async () => {
    const id = await acceptRequest('합성이동', slot(12));
    await notify(`합성이동님, 커트, ${slot(13).text}, 예약이 변경되었습니다.`);
    await worker.runShop(shop);
    assert.deepEqual((await cards('booking_change')).map((c) => [c.payload.target.appointmentId, c.payload.startAt]), [[id, slot(13).start.toISOString()]]);
    assert.equal((await cards('booking_registration')).filter((c) => c.status === 'pending').length, 0);
  });

  it('변경·취소 카드 목록에 대상 예약의 손님 이름이 보인다 — 연결된 고객, 이름만 있는 네이버 예약, 동명이인 후보', async () => {
    const shown = () => db.withShop(shop, (client) => listHomeCards(client, shop, null, 50))
      .then((list) => list.filter((c) => c.kind === 'booking_change' || c.kind === 'booking_cancel').map((c) => [c.kind, c.customer]));
    const linked = await acceptRequest('합성목록', slot(24));
    await notify(`합성목록님, 커트, ${slot(25).text}, 예약이 변경되었습니다.`);
    await worker.runShop(shop);
    const customerId = (await appts()).find((a) => a.id === linked).customer_id;
    assert.deepEqual(await shown(), [['booking_change', { id: customerId, name: '합성목록', phone: null, hidden: false }]]);

    await clear();
    await notify(`합성이름만님, 커트, ${slot(26).text}, 새로운 예약이 확정되었습니다.`);
    await notify(`합성이름만님, 커트, ${slot(27).text}, 예약이 변경되었습니다.`, '네이버 예약', new Date(Date.now() + 1000));
    await worker.runShop(shop);
    assert.deepEqual(await shown(), [['booking_change', { id: null, name: '합성이름만', phone: null, hidden: false }]]);

    await clear();
    await acceptRequest('합성동명', slot(28), { customerPhone: '01000000281' });
    await acceptRequest('합성동명', slot(29), { customerPhone: '01000000291' });
    await notify(`합성동명님, 커트, ${slot(30).text}, 예약이 변경되었습니다.`);
    await worker.runShop(shop);
    assert.deepEqual(await shown(), [['booking_change', { id: null, name: '합성동명', phone: null, hidden: false }]]);

    await clear();
    await acceptRequest('합성옛이름', slot(31), { customerName: '합성새이름' });
    await notify(`합성옛이름님, 커트, ${slot(31).text}, 예약이 취소되었습니다.`);
    await worker.runShop(shop);
    assert.deepEqual((await shown()).map(([kind, who]) => [kind, who.name]), [['booking_cancel', '합성새이름']]);
  });

  it('시각을 고쳐 수락한 예약에 네이버가 같은 시각으로 변경 알림을 보내면 변경 카드를 또 만들지 않는다(D-186 뒤)', async () => {
    const moved = slot(20);
    const id = await acceptRequest('합성맞춤', slot(19), { startAt: moved.start.toISOString() });
    const change = await notify(`합성맞춤님, 커트, ${moved.text}, 예약이 변경되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await cards('booking_change')).length, 0);
    assert.equal((await cards('booking_registration')).filter((c) => c.status === 'pending').length, 0);
    assert.deepEqual([(await contact(change)).status, (await contact(change)).filter_reason], ['ignored', 'naver_duplicate']);
    const { rows: [a] } = await admin.query('SELECT start_at, status FROM crm.appointment WHERE id = $1', [id]);
    assert.deepEqual([a.start_at.toISOString(), a.status], [moved.start.toISOString(), 'scheduled']);
  });

  it('같은 시각이라도 시술이 바뀐 변경 알림은 변경 카드(#397 리뷰)', async () => {
    const { rows: [a, b] } = await admin.query("INSERT INTO crm.menu (shop_id, name) VALUES ($1, '합성시술가'), ($1, '합성시술나') RETURNING id", [shop]);
    try {
      const s = slot(21);
      const id = await acceptRequest('합성바꿈', s);
      await admin.query('UPDATE crm.appointment SET menu_id = $2 WHERE id = $1', [id, a.id]);
      await notify(`합성바꿈님, 합성시술나, ${s.text}, 예약이 변경되었습니다.`);
      await worker.runShop(shop);
      assert.deepEqual((await cards('booking_change')).map((c) => [c.payload.target.appointmentId, c.payload.menuId]), [[id, b.id]]);
    } finally {
      for (const t of ['action_cards', 'appointment', 'menu']) await admin.query(`DELETE FROM crm.${t} WHERE shop_id = $1`, [shop]);
    }
  });

  it('같은 이름 예약이 둘이면 하나가 이미 새 시각이어도 변경 카드(#397 리뷰)', async () => {
    const first = await acceptRequest('합성둘', slot(22));
    const second = await acceptRequest('합성둘', slot(23));
    await notify(`합성둘님, 커트, ${slot(23).text}, 예약이 변경되었습니다.`);
    await worker.runShop(shop);
    const [card] = await cards('booking_change');
    assert.deepEqual(card.payload.candidates.map((c) => c.appointmentId).sort(), [first, second].sort());
  });

  it('신청 카드를 수락한 예약의 확정 알림은 같은 예약으로 본다 — 예약도 등록 카드도 더 만들지 않는다', async () => {
    for (const on of [true, false]) {
      await admin.query('UPDATE crm.shop SET naver_confirmed_auto_apply = $2 WHERE id = $1', [shop, on]);
      const s = slot(on ? 15 : 16);
      const before = (await appts()).length;
      await acceptRequest('합성확정', s);
      const id = await notify(`합성확정님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`);
      await worker.runShop(shop);
      assert.equal((await appts()).length, before + 1);
      assert.equal((await cards('booking_registration')).filter((c) => c.status === 'pending').length, 0);
      assert.deepEqual([(await contact(id)).status, (await contact(id)).filter_reason], ['ignored', 'naver_duplicate']);
    }
  });

  it('이름을 고쳐 수락한 예약의 확정 알림도 같은 예약으로 본다', async () => {
    const s = slot(17);
    await acceptRequest('합성별칭', s, { customerName: '합성실명' });
    const id = await notify(`합성별칭님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts()).length, 1);
    assert.equal((await contact(id)).filter_reason, 'naver_duplicate');
  });

  it('같은 시각이라도 다른 손님의 확정 알림은 지금처럼 겹침 카드', async () => {
    const s = slot(18);
    await acceptRequest('합성먼저', s);
    await notify(`합성나중님, 커트, ${s.text}, 새로운 예약이 확정되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts()).length, 1);
    assert.equal((await cards('booking_registration')).filter((c) => c.status === 'pending').length, 1);
  });

  it('캘린더에 없는 예약의 취소 알림은 같은 시각 다른 예약을 건드리지 않고 카드도 없다', async () => {
    const s = slot(14);
    await acceptRequest('합성남음', s);
    const id = await notify(`합성없음님, 커트, ${s.text}, 예약이 취소되었습니다.`);
    await worker.runShop(shop);
    assert.equal((await appts())[0].status, 'scheduled');
    assert.equal((await cards('booking_cancel')).length, 0);
    assert.equal((await contact(id)).status, 'context');
  });

  it('사흘 전 알림이 이제 올라와도 시각 없는 카드는 서버가 받은 뒤 48시간 남고, 받음은 알림이 온 때다', async () => {
    const sent = new Date(Date.now() - 3 * 86_400_000);
    const id = await notify('합성늦음님, 커트, 다음 주 언젠가, 새로운 예약이 접수되었습니다.', '예약신청', sent);
    await worker.runShop(shop);
    const { rows: [card] } = await admin.query(`SELECT a.payload, a.expires_at, c.received_at FROM crm.action_cards a
      JOIN crm.inbound_contact c ON c.id = a.contact_id WHERE a.shop_id = $1 AND a.contact_id = $2`, [shop, id]);
    assert.equal(card.payload.startAt, null);
    assert.equal(card.payload.receivedAt, sent.toISOString());
    assert.equal(card.expires_at.getTime(), card.received_at.getTime() + 48 * 3_600_000);
  });

  it('리포트는 ignored, 날짜 없는 알림은 context(72시간 뒤 말소)', async () => {
    const report = await notify('주간리포트가 발행되었습니다.', '스마트플레이스');
    const missed = await notify('부재중 콜이 있습니다.', '스마트플레이스');
    await worker.runShop(shop);
    assert.equal((await contact(report)).filter_reason, 'naver_non_booking');
    const m = await contact(missed);
    assert.deepEqual([m.status, m.filter_reason], ['context', 'naver_without_slot']);
    assert.ok(m.purge_due_at);
  });
});
