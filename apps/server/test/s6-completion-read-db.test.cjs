require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { listCompletionActions, previewCompletionAction } = require('../dist/actions/completion-read.service.js');

const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const [menu, template] = [randomUUID(), randomUUID()];
const deduction = { instrument: 'prepaid', quantity: 20000 };
let customerCount = 0;
const list = (query = {}, shopId = shop) => db.withShopSnapshot(shopId, (tx) => listCompletionActions(tx, shopId, query));
const preview = (id, body = {}, shopId = shop) => db.withShopSnapshot(shopId, (tx) =>
  previewCompletionAction(tx, shopId, id, { customerVersion: 1, cardVersion: 1, ...body }));

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id,name) VALUES ($1,'Read S6'),($2,'Read other shop')", shops);
  await admin.query("UPDATE crm.shop SET owner_contact_phone = '01000000000' WHERE id = ANY($1::uuid[])", [shops]);
  await admin.query("INSERT INTO crm.menu (id,shop_id,name,default_price) VALUES ($1,$2,'Synthetic menu',30000)", [menu, shop]);
  await admin.query(`UPDATE crm.shop SET sms_templates = jsonb_set(jsonb_set(sms_templates,
      '{post_amount}', (sms_templates->'post_amount') || jsonb_build_object('id', $1::text, 'body', '{고객 이름} / {오늘 차감 금액} / {지갑 잔액}')),
      '{post_general,body}', to_jsonb('{고객 이름} / {매장 위치·링크}'::text))
    WHERE id = $2`, [template, shop]);
});

after(async () => {
  await db.onModuleDestroy();
  try {
    for (const table of ['action_cards','wallet_entry','customer_pass','appointment','customer','menu','shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.event_log WHERE shop_id = ANY($1)', [shops]);
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

async function fixture({ at = '2026-11-29T08:00:00.123456Z', priority = 100, shopId = shop, status = 'pending', menuName = 'Synthetic menu' } = {}) {
  const [customer, appointment, id] = Array.from({ length: 3 }, () => randomUUID());
  const phone = '010' + String(++customerCount).padStart(8, '0');
  await admin.query("INSERT INTO crm.customer (id,shop_id,name,phone,created_source) VALUES ($1,$2,'Synthetic',$3,'web_manual')", [customer, shopId, phone]);
  await admin.query(`INSERT INTO crm.appointment (id,shop_id,customer_id,menu_id,start_at,duration_min,menu_name_snapshot,created_source)
    VALUES ($1,$2,$3,$4,$5,60,$6,'web_manual')`, [appointment, shopId, customer, shopId === shop ? menu : null, at, menuName]);
  await admin.query(`INSERT INTO crm.action_cards (id,shop_id,customer_id,appointment_id,appointment_version,available_at,
    initial_deduction,priority_rank,status,resolved_at,dismiss_reason)
    VALUES ($1,$2,$3,$4,1,now(),$5,$6,$7,CASE WHEN $7='pending' THEN NULL ELSE now() END,
    CASE WHEN $7='dismissed' THEN 'user' END)`, [id, shopId, customer, appointment, deduction, priority, status]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id,customer_id,unit_type,label,signed_delta)
    VALUES ($1,$2,'amount','payment',50000)`, [shopId, customer]);
  return { id, appointment, customer };
}

test('우선순위·마이크로초·동일 시각 ID 순서로 페이지를 나누고 다른 매장과 해제 카드를 제외한다', async () => {
  const high = await fixture({ priority: 101, at: '2026-11-29T10:00:00Z' });
  const early = await fixture({ at: '2026-11-29T08:00:00.123001Z' });
  const tied = [await fixture(), await fixture()].map(({ id }) => id).sort();
  await fixture({ priority: 900, status: 'dismissed' });
  await fixture({ priority: 900, shopId: otherShop });
  let cursor;
  const ids = [];
  do {
    const page = await list({ status: 'pending', limit: '1', cursor });
    assert.equal(page.items.length, 1);
    ids.push(page.items[0].id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && ids.length <= 4);
  assert.deepEqual(ids, [high.id, early.id, ...tied]);
  assert.equal(cursor, undefined);
  assert.deepEqual((await list()).items[0].deduction, { ...deduction, rank: 2 });
});

test('잘못된 필터와 PostgreSQL이 받아들일 수 없는 커서를 400으로 거절한다', async () => {
  const { id } = await fixture();
  const cursor = Buffer.from(JSON.stringify({ v: '100|2026-02-30T09:00:00.123456Z', id })).toString('base64url');
  await assert.rejects(list({ cursor }), { status: 400, code: 'INVALID_CURSOR' });
  await assert.rejects(list({ limit: '101' }), { status: 400, code: 'INVALID_LIMIT' });
  await assert.rejects(list({ status: ['pending', 'pending'] }), { status: 400 });
  await assert.rejects(list({ shopId: otherShop }), { status: 400 });
});

test('미리 보기는 최신 차감·문자와 인라인 이름을 반환하고 원본과 지갑·메시지를 유지한다', async () => {
  const { id, appointment, customer } = await fixture();
  const result = await preview(id, { customerName: 'Preview name' });
  assert.deepEqual(result.deduction, { instrument: 'prepaid', quantity: 30000, rank: 2 });
  assert.deepEqual([result.valid, result.templateId, result.templateSlot, result.messageType], [true, template, 'post_amount', 'SMS']);
  assert.equal(result.renderedPreview, 'Preview name / 30,000원 / 20,000원\n문의 010-0000-0000');
  assert.equal(result.byteLength, 34 + 19);
  const { rows: [stored] } = await admin.query(`SELECT c.initial_deduction, c.version, c.status,
    (SELECT name FROM crm.customer WHERE id = $3) AS name, (SELECT status FROM crm.appointment WHERE id = $2) AS appointment,
    (SELECT count(*)::int FROM crm.wallet_entry WHERE customer_id = $3) AS entries,
    (SELECT count(*)::int FROM crm.sms_messages WHERE action_card_id = $1) AS messages
    FROM crm.action_cards c WHERE c.id = $1`, [id, appointment, customer]);
  assert.deepEqual(stored, { initial_deduction: deduction, version: 1, status: 'pending', name: 'Synthetic', appointment: 'scheduled', entries: 1, messages: 0 });
});

test('M7-R14: 원장 연락 번호가 없으면 미리 보기에 이유를 남기고 문자를 만들지 않는다', async (t) => {
  await admin.query('UPDATE crm.shop SET owner_contact_phone = NULL WHERE id = $1', [shop]);
  t.after(() => admin.query("UPDATE crm.shop SET owner_contact_phone = '01000000000' WHERE id = $1", [shop]));
  const { id } = await fixture();
  const result = await preview(id);
  assert.ok(result.warnings.some(({ code }) => code === 'missing_owner_phone'));
  assert.deepEqual([result.valid, result.renderedPreview, result.messageType], [false, '', null]);
  assert.deepEqual(result.deduction, { instrument: 'prepaid', quantity: 30000, rank: 2 });
});

test('D-123: 메뉴가 빈 예약에 {메뉴} 양식이 걸리면 미리 보기도 기본 문구로 보여 준다', async (t) => {
  await admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_amount,body}', to_jsonb('{고객 이름} / {메뉴} / {지갑 잔액}'::text)) WHERE id = $1", [shop]);
  t.after(() => admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_amount,body}', to_jsonb('{고객 이름} / {오늘 차감 금액} / {지갑 잔액}'::text)) WHERE id = $1", [shop]));
  const { id } = await fixture({ menuName: null });
  const result = await preview(id);
  assert.deepEqual([result.valid, result.templateSlot, result.missingVariables], [true, 'post_amount', []]);
  assert.equal(result.renderedPreview, '[Read S6] Synthetic님, 방문 감사합니다.\n문의 010-0000-0000');
  assert.ok(!result.warnings.some(({ code }) => code === 'MISSING_VARIABLE'));
});

test('차감을 생략하면 일반 방문 슬롯과 누락 변수를 반환하며 타 매장·버전·대상 변경을 거절한다', async () => {
  const { id, appointment } = await fixture();
  const result = await preview(id, { walletOverride: { instrument: 'prepaid', amount: 0 } });
  assert.deepEqual([result.deduction.instrument, result.templateSlot, result.valid, result.missingVariables, result.messageType],
    ['skipped', 'post_general', false, ['매장 위치·링크'], null]);
  await assert.rejects(preview(id, {}, otherShop), { status: 404 });
  await assert.rejects(preview(id, { customerVersion: 2 }), { status: 409, code: 'VERSION_CONFLICT' });
  await assert.rejects(preview(id, { action: 'approve' }), { status: 422 });
  await admin.query("UPDATE crm.appointment SET start_at = start_at + interval '1 us' WHERE id = $1", [appointment]);
  await assert.rejects(preview(id), { status: 409, code: 'INVALID_TRANSITION' });
});

test('횟수권을 지정하면 공유 렌더러가 차감 뒤 잔여 횟수로 사후 문자를 계산한다', async () => {
  const { id, customer } = await fixture();
  const passId = randomUUID();
  await admin.query(`INSERT INTO crm.customer_pass (id,shop_id,customer_id,name) VALUES ($1,$2,$3,'Synthetic pass')`, [passId, shop, customer]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id,customer_id,pass_id,unit_type,label,signed_delta)
    VALUES ($1,$2,$3,'sessions','payment',5)`, [shop, customer, passId]);
  await admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_session,body}', to_jsonb('{횟수권 이름} / {남은 횟수}'::text)) WHERE id = $1", [shop]);
  const result = await preview(id, { walletOverride: { instrument: 'pass', passId, sessions: 2 } });
  assert.deepEqual(result.deduction, { instrument: 'pass', passId, quantity: 2, rank: 1 });
  assert.deepEqual([result.valid, result.templateSlot, result.renderedPreview], [true, 'post_session', 'Synthetic pass / 3회\n문의 010-0000-0000']);
  // 잔여보다 많이 지정해도 422 없이 음수 잔여 경고와 함께 미리 본다.
  const over = await preview(id, { walletOverride: { instrument: 'pass', passId, sessions: 7 } });
  assert.deepEqual([over.valid, over.renderedPreview], [true, 'Synthetic pass / -2회\n문의 010-0000-0000']);
  assert.deepEqual(over.warnings.find(({ code }) => code === 'INSUFFICIENT_BALANCE'), { code: 'INSUFFICIENT_BALANCE', projectedBalance: -2 });
});

test('선불금 차감 미리 보기도 발송 때처럼 활성 대표 횟수권 이름과 잔여 횟수를 채운다', async () => {
  const { id, customer } = await fixture();
  const [primary, other] = [randomUUID(), randomUUID()];
  await admin.query(`INSERT INTO crm.customer_pass (id,shop_id,customer_id,name,is_primary) VALUES
    ($1,$3,$4,'Synthetic primary',true),($2,$3,$4,'Synthetic other',false)`, [primary, other, shop, customer]);
  await admin.query(`INSERT INTO crm.wallet_entry (shop_id,customer_id,pass_id,unit_type,label,signed_delta)
    VALUES ($1,$2,$3,'sessions','payment',4),($1,$2,$4,'sessions','payment',9)`, [shop, customer, primary, other]);
  await admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_amount,body}', to_jsonb('{오늘 차감 금액} / {횟수권 이름} / {남은 횟수}'::text)) WHERE id = $1", [shop]);
  try {
    const result = await preview(id, { walletOverride: { instrument: 'prepaid', amount: 10000 } });
    assert.deepEqual([result.deduction.instrument, result.templateSlot, result.valid, result.missingVariables],
      ['prepaid', 'post_amount', true, []]);
    assert.equal(result.renderedPreview, '10,000원 / Synthetic primary / 4회\n문의 010-0000-0000');
  } finally {
    await admin.query("UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, '{post_amount,body}', to_jsonb('{고객 이름} / {오늘 차감 금액} / {지갑 잔액}'::text)) WHERE id = $1", [shop]);
  }
});

test('HTTP 목록·미리 보기는 쿠키와 Bearer의 검증된 매장을 쓰고 미리 보기를 200으로 답한다', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { AppModule } = require('../dist/app.module.js');
  const { signCookie, APP_SESSION_PURPOSE } = require('../dist/owner-session.js');
  const [owner, otherOwner] = [randomUUID(), randomUUID()];
  await admin.query('INSERT INTO crm.shop_member (shop_id,user_id) VALUES ($1,$2),($3,$4)', [shop, owner, otherShop, otherOwner]);
  const { id } = await fixture();
  const key = Buffer.alloc(32, 0x73);
  Object.assign(process.env, { BV_OWNER_CONSENT_VERSION: '', BV_OWNER_CONSENT_TEXT: '',
    BV_SESSION_SECRET: key.toString('hex'), KAKAO_CLIENT_ID: 'test-client',
    KAKAO_CLIENT_SECRET: 'test-secret', KAKAO_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/kakao/callback' });
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = (await app.getUrl()) + '/api/actions';
    assert.equal((await fetch(url)).status, 401);
    const cookie = 'bv_session=' + signCookie(key, 'owner-session', `${owner}:${shop}`, 60);
    assert.ok((await (await fetch(url, { headers: { cookie } })).json()).items.some((item) => item.id === id));
    const dryRun = (user, shopId) => fetch(`${url}/${id}/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        authorization: 'Bearer ' + signCookie(key, APP_SESSION_PURPOSE, `${user}:${shopId}`, 60) },
      body: JSON.stringify({ cardVersion: 1, customerVersion: 1 }),
    });
    assert.equal((await dryRun(owner, shop)).status, 200);
    assert.equal((await dryRun(otherOwner, otherShop)).status, 404);
  } finally {
    await app.close();
  }
});
