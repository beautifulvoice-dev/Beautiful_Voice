const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { openShop, recordOperatorConsent, reissueOwnerInvite, INVITE_DAYS } = require('../dist/provisioning/open-shop.js');
const { DEFAULT_SMS_TEMPLATES } = require('@bv/sms');

// A1 매장 열기(정본 M1 O-3, AC-O-3-1): 운영자 명령 한 번으로 매장·원장 자리·기본 문자 양식·설정 행·초대를 만든다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const created = [];
const hash = (token) => createHash('sha256').update(token).digest();

before(() => admin.connect());

after(async () => {
  try {
    for (const table of ['event_log', 'sms_templates', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [created]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [created]);
  } finally {
    await admin.end();
  }
});

// 운영 CLI와 같은 권한(bv_provision)으로 한 트랜잭션 안에서 돌린다.
async function asProvisioner(run) {
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE bv_provision');
    const result = await run(admin);
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

async function open(name = 'A1 합성 매장') {
  const result = await asProvisioner((client) => openShop(client, { name }));
  created.push(result.shopId);
  return result;
}

test('명령 한 번으로 매장·설정 행·기본 문자 양식·원장 자리·초대가 생긴다 (AC-O-3-1)', async () => {
  const { shopId, invite } = await open();
  const { rows: [shop] } = await admin.query('SELECT name, timezone FROM crm.shop WHERE id = $1', [shopId]);
  assert.deepEqual(shop, { name: 'A1 합성 매장', timezone: 'Asia/Seoul' });
  const settings = await admin.query('SELECT 1 FROM crm.shop WHERE id = $1', [shopId]);
  assert.equal(settings.rowCount, 1);
  // 기본 문구(정본 부록 91.1, D-96·D-116)는 빈 메뉴 대체 문구(D-123, @bv/sms)와 같다.
  const templates = await admin.query('SELECT template_key, body FROM crm.sms_templates WHERE shop_id = $1', [shopId]);
  assert.deepEqual(Object.fromEntries(templates.rows.map(({ template_key, body }) => [template_key, body])), { ...DEFAULT_SMS_TEMPLATES });
  const { rows: [owner] } = await admin.query('SELECT user_id, kakao_user_id FROM crm.shop_member WHERE shop_id = $1', [shopId]);
  assert.ok(owner.user_id);
  assert.equal(owner.kakao_user_id, null, '원장 카카오 계정은 초대를 쓸 때 묶인다');
  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);
  const days = (invite.expiresAt.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > INVITE_DAYS - 0.01 && days <= INVITE_DAYS);
});

test('초대 코드 원문은 DB에 없고 해시만 남는다', async () => {
  const { shopId, invite } = await open();
  const { rows } = await admin.query('SELECT invite_token_hash, invite_expires_at, kakao_user_id FROM crm.shop_member WHERE shop_id = $1', [shopId]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].invite_token_hash, hash(invite.token));
  assert.equal(rows[0].invite_expires_at.getTime(), invite.expiresAt.getTime());
  assert.equal(rows[0].kakao_user_id, null);
});

test('초대를 다시 발급하면 이전 초대는 무효가 되고 새 초대 하나만 살아 있다', async () => {
  const { shopId, invite: first } = await open();
  const second = await asProvisioner((client) => reissueOwnerInvite(client, shopId));
  assert.notEqual(second.token, first.token);
  // 원장 자리의 초대 칸을 덮어쓴다(052). 이전 해시는 어디에도 남지 않아 쓸 수 없다.
  const { rows } = await admin.query('SELECT invite_token_hash FROM crm.shop_member WHERE invite_token_hash = ANY($1)',
    [[hash(first.token), hash(second.token)]]);
  assert.deepEqual(rows.map((row) => row.invite_token_hash), [hash(second.token)]);
  // 무효가 된 이전 초대는 영구 줄로 남는다(#262 리뷰).
  const { rows: revoked } = await admin.query(`SELECT result_code, actor, expires_at FROM crm.event_log
    WHERE shop_id = $1 AND event_type = 'owner_invite'`, [shopId]);
  assert.deepEqual(revoked, [{ result_code: 'revoked', actor: 'operator', expires_at: null }]);
});

test('원장이 이미 연결된 매장에는 초대를 다시 발급하지 않는다', async () => {
  const { shopId } = await open();
  await admin.query("UPDATE crm.shop_member SET kakao_user_id = '9900000001' WHERE shop_id = $1", [shopId]);
  await assert.rejects(asProvisioner((client) => reissueOwnerInvite(client, shopId)), { code: 'OWNER_ALREADY_LINKED' });
  await assert.rejects(asProvisioner((client) => reissueOwnerInvite(client, '00000000-0000-4000-8000-000000000000')),
    { code: 'SHOP_NOT_FOUND' });
});

test('원장 연락 번호를 함께 넣으면 숫자만 저장하고, 빼면 비어 있고, 틀리면 아무것도 만들지 않는다 (M1-R2)', async () => {
  const withPhone = await asProvisioner((client) => openShop(client, { name: 'A1 번호 합성', ownerContactPhone: '010-0000-0002' }));
  created.push(withPhone.shopId);
  const { shopId: without } = await open();
  const { rows } = await admin.query(
    'SELECT id AS shop_id, owner_contact_phone FROM crm.shop WHERE id = ANY($1)', [[withPhone.shopId, without]]);
  const phoneOf = (id) => rows.find((row) => row.shop_id === id).owner_contact_phone;
  assert.deepEqual([phoneOf(withPhone.shopId), phoneOf(without)], ['01000000002', null]);

  const name = `A1 번호 틀림 ${Date.now()}`;
  await assert.rejects(asProvisioner((client) => openShop(client, { name, ownerContactPhone: '1588-0000' })), { code: 'INVALID_OWNER_CONTACT_PHONE' });
  assert.equal((await admin.query('SELECT 1 FROM crm.shop WHERE name = $1', [name])).rowCount, 0);
});

test('개설 계정은 지금 매장(app.shop_id)의 원장 번호만 고친다 — 다른 매장 번호는 0행 (045)', async () => {
  const { shopId: a } = await open('A1 범위 합성 A');
  const { shopId: b } = await open('A1 범위 합성 B');
  const changed = await asProvisioner(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1, true)", [a]);
    const other = await client.query("UPDATE crm.shop SET owner_contact_phone = '01000000003' WHERE id = $1", [b]);
    const own = await client.query("UPDATE crm.shop SET owner_contact_phone = '01000000004' WHERE id = $1", [a]);
    return [other.rowCount, own.rowCount];
  });
  assert.deepEqual(changed, [0, 1]);
  const { rows } = await admin.query('SELECT id, owner_contact_phone FROM crm.shop WHERE id = ANY($1)', [[a, b]]);
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.id, row.owner_contact_phone])), { [a]: '01000000004', [b]: null });
});

test('이름이 비었거나 너무 길면 아무것도 만들지 않는다', async () => {
  const names = ['', '   ', 'x'.repeat(61)];
  for (const name of names) {
    await assert.rejects(asProvisioner((client) => openShop(client, { name })), { code: 'INVALID_SHOP_NAME' });
  }
  // 다른 테스트 파일이 같은 DB에 매장을 만들므로 전체 수가 아니라 이 이름들로만 센다.
  const { rows: [{ n }] } = await admin.query('SELECT count(*)::int AS n FROM crm.shop WHERE name = ANY($1)', [names]);
  assert.equal(n, 0);
});

test('중간에 실패하면 매장·양식·원장 자리·초대가 하나도 남지 않는다', async () => {
  const name = `A1 롤백 ${Date.now()}`;
  await assert.rejects(asProvisioner(async (client) => {
    await openShop(client, { name });
    throw new Error('synthetic failure after open');
  }));
  const { rowCount } = await admin.query('SELECT 1 FROM crm.shop WHERE name = $1', [name]);
  assert.equal(rowCount, 0);
});

test('앱 역할(bv_app)은 매장을 만들거나 초대를 읽을 수 없다', async () => {
  const { shopId } = await open();
  for (const sql of [
    "INSERT INTO crm.shop (name) VALUES ('Synthetic app shop')",
    'SELECT invite_token_hash FROM crm.shop_member',
  ]) {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE bv_app');
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
      await assert.rejects(admin.query(sql), { code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  }
});

test('이미 있는 매장은 019·027 기본 문구 그대로인 칸만 새 기본 문구로 바뀌고, 원장이 고친 칸은 그대로다', async () => {
  const { readFileSync } = require('node:fs');
  const path = require('node:path');
  const sql = readFileSync(path.join(__dirname, '..', 'db', 'migrations', '031-a1-open-shop.sql'), 'utf8');
  const update = sql.slice(sql.indexOf('ALTER TABLE crm.sms_templates NO FORCE'),
    sql.indexOf('ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY;'));
  const { rows: [shop] } = await admin.query("INSERT INTO crm.shop (name) VALUES ('A1 기존 매장') RETURNING id");
  created.push(shop.id);
  const edited = '[{매장 이름}] {고객 이름}님, 원장이 고친 문구예요.';
  await admin.query(`
    INSERT INTO crm.sms_templates (shop_id, template_key, body) VALUES
      ($1, 'pre_visit', '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} {메뉴} 예약 안내드립니다.'),
      ($1, 'post_session', E'[{매장 이름}] {고객 이름}님, 오늘 {메뉴} 받으시느라 고생 많으셨습니다.\\n오늘 {오늘 차감 횟수} 차감되어 남은 횟수는 {남은 횟수}입니다.'),
      ($1, 'post_amount', '[{매장 이름}] {고객 이름}님, 오늘 {오늘 차감 금액} 차감 후 잔액 {지갑 잔액}입니다.'),
      ($1, 'post_general', $2)`, [shop.id, edited]);
  await admin.query('BEGIN');
  try {
    await admin.query(update);
    await admin.query('ALTER TABLE crm.sms_templates FORCE ROW LEVEL SECURITY');
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
  const { rows } = await admin.query('SELECT template_key, body, version FROM crm.sms_templates WHERE shop_id = $1 ORDER BY 1', [shop.id]);
  const visit = '[{매장 이름}] {고객 이름}님, 방문 감사합니다.';
  assert.deepEqual(rows, [
    { template_key: 'post_amount', body: visit, version: 2 },
    { template_key: 'post_general', body: edited, version: 1 },
    { template_key: 'post_session', body: visit, version: 2 },
    { template_key: 'pre_visit', body: '[{매장 이름}] {고객 이름}님, {예약 날짜·시간} 약속이세요. 감사합니다.', version: 2 },
  ]);
});

// D-131 전환기: 대면 서명을 받은 매장은 운영자 명령으로 원장 동의를 기록한다. 원장이 초대를 쓰기 전에도 된다.
const CONSENT = { version: 'synthetic-consent-v1', text: '합성 동의 문구' };

test('D-131: 운영자 명령으로 원장 동의를 기록하고, 다시 돌려도 한 줄이며, 앱 역할은 그 동의를 읽는다', async () => {
  const { shopId } = await open();
  const first = await asProvisioner((client) => recordOperatorConsent(client, shopId, CONSENT));
  assert.equal(first.recorded, true);
  const again = await asProvisioner((client) => recordOperatorConsent(client, shopId, CONSENT));
  assert.deepEqual(again, { userId: first.userId, recorded: false });
  // 동의는 그 매장 공통 기록에 영구 보관(expires_at NULL)으로 남는다(052).
  const { rows } = await admin.query(`SELECT detail, actor, expires_at FROM crm.event_log
    WHERE shop_id = $1 AND event_type = 'owner_consent'`, [shopId]);
  assert.deepEqual(rows, [{ detail: { version: CONSENT.version, text: CONSENT.text }, actor: 'operator', expires_at: null }]);

  // 서버 동의 검사(bv_app, 로그인한 원장 본인)가 이 기록을 본다.
  const database = new DatabaseService();
  try {
    assert.equal(await database.ownerConsentAccepted(first.userId, CONSENT.version), true);
    assert.equal(await database.ownerConsentAccepted(first.userId, 'synthetic-consent-v2'), false);
  } finally {
    await database.onModuleDestroy();
  }
});

test('D-131: 없는 매장이면 SHOP_NOT_FOUND이고 아무것도 남지 않는다', async () => {
  await assert.rejects(asProvisioner((client) => recordOperatorConsent(client, '00000000-0000-4000-8000-000000000000', CONSENT)),
    { code: 'SHOP_NOT_FOUND' });
});

test('D-131: 앱 역할은 운영자 동의(operator)나 영구 보관 줄을 쓸 수 없고, 운영 역할은 동의 말고 다른 기록을 쓸 수 없다', async () => {
  const { shopId } = await open();
  const consentRow = (actor) => [`INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, detail, expires_at)
    VALUES ($1, gen_random_uuid(), 'owner_consent', 'accepted', $2, '{"version":"v","text":"t"}', NULL)`, [shopId, actor]];
  for (const [sql, params] of [
    consentRow('operator'),
    [`INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, expires_at)
      VALUES ($1, gen_random_uuid(), 'synthetic', 'ok', NULL)`, [shopId]],
  ]) {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE bv_app');
      await admin.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
      await assert.rejects(admin.query(sql, params), { code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  }
  await assert.rejects(asProvisioner(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    await client.query(`INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, expires_at)
      VALUES ($1, gen_random_uuid(), 'synthetic', 'ok', 'operator', NULL)`, [shopId]);
  }), { code: '42501' });
  await assert.rejects(asProvisioner(async (client) => {
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const [sql, params] = consentRow('owner');
    await client.query(sql, params);
  }), { code: '42501' });
});

