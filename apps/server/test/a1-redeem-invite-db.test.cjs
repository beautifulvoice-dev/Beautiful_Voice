require('reflect-metadata');
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { hashInviteToken } = require('../dist/provisioning/open-shop.js');
const { openShop, reissueOwnerInvite } = require('../dist/provisioning/open-shop.js');

// A1-2 초대 링크 로그인(M01 O-3): 원장이 초대 코드로 카카오 로그인하면 그 카카오 ID가 매장 원장 자리에 묶인다.
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const database = new DatabaseService();
const created = [];
let nextKakao = 9_810_000_000;
const kakao = () => String(nextKakao++);

before(async () => {
  await admin.connect();
  await database.onModuleInit();
});

after(async () => {
  try {
    await database.onModuleDestroy();
    for (const table of ['event_log', 'sms_templates', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [created]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [created]);
  } finally {
    await admin.end();
  }
});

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

async function open() {
  const result = await asProvisioner((client) => openShop(client, { name: 'A1-2 합성 매장' }));
  created.push(result.shopId);
  return result;
}

const owner = (shopId) => admin.query('SELECT user_id, kakao_user_id FROM crm.shop_member WHERE shop_id = $1', [shopId])
  .then(({ rows: [row] }) => row);

test('초대를 쓰면 카카오 ID가 원장 자리에 묶이고, 그 뒤엔 보통 로그인으로 매장이 열린다', async () => {
  const { shopId, invite } = await open();
  const kakaoId = kakao();
  const result = await database.redeemOwnerInvite(invite.token, kakaoId);
  const { user_id: userId } = await owner(shopId);
  assert.deepEqual(result, { status: 'linked', owner: { userId, shopId } });
  assert.equal((await owner(shopId)).kakao_user_id, kakaoId);
  // 쓴 초대는 영구 기록으로 남는다(052).
  const { rows } = await admin.query(`SELECT result_code, actor, expires_at FROM crm.event_log
    WHERE shop_id = $1 AND event_type = 'owner_invite'`, [shopId]);
  assert.deepEqual(rows, [{ result_code: 'used', actor: 'owner', expires_at: null }]);
  assert.deepEqual(await database.findKakaoOwner(kakaoId), { userId, shopId });
});

test('같은 원장이 쓴 초대 링크를 다시 누르면 그냥 로그인된다', async () => {
  const { shopId, invite } = await open();
  const kakaoId = kakao();
  await database.redeemOwnerInvite(invite.token, kakaoId);
  const again = await database.redeemOwnerInvite(invite.token, kakaoId);
  assert.equal(again.status, 'linked');
  assert.equal(again.owner.shopId, shopId);
});

test('이미 쓴 초대를 다른 카카오 계정이 쓰면 거절하고 원장은 그대로다', async () => {
  const { shopId, invite } = await open();
  const first = kakao();
  await database.redeemOwnerInvite(invite.token, first);
  assert.deepEqual(await database.redeemOwnerInvite(invite.token, kakao()), { status: 'invalid' });
  assert.equal((await owner(shopId)).kakao_user_id, first);
});

test('모르는 코드·무효가 된 초대는 거절한다', async () => {
  assert.deepEqual(await database.redeemOwnerInvite('A'.repeat(43), kakao()), { status: 'invalid' });
  const { shopId, invite: old } = await open();
  const fresh = await asProvisioner((client) => reissueOwnerInvite(client, shopId));
  assert.deepEqual(await database.redeemOwnerInvite(old.token, kakao()), { status: 'invalid' });
  assert.equal((await owner(shopId)).kakao_user_id, null);
  assert.equal((await database.redeemOwnerInvite(fresh.token, kakao())).status, 'linked');
});

test('만료된 초대는 따로 알려 준다(운영자에게 다시 발급 요청)', async () => {
  const { shopId, invite } = await open();
  await admin.query("UPDATE crm.shop_member SET invite_expires_at = now() - interval '1 day' WHERE shop_id = $1", [shopId]);
  assert.deepEqual(await database.redeemOwnerInvite(invite.token, kakao()), { status: 'expired' });
  assert.equal((await owner(shopId)).kakao_user_id, null);
});

test('이미 다른 매장 원장인 카카오 계정은 새 매장 초대를 쓸 수 없다', async () => {
  const a = await open();
  const b = await open();
  const kakaoId = kakao();
  await database.redeemOwnerInvite(a.invite.token, kakaoId);
  assert.deepEqual(await database.redeemOwnerInvite(b.invite.token, kakaoId), { status: 'kakao_in_use' });
  assert.equal((await owner(b.shopId)).kakao_user_id, null);
  const { rows: [row] } = await admin.query('SELECT invite_token_hash FROM crm.shop_member WHERE shop_id = $1', [b.shopId]);
  assert.deepEqual(row.invite_token_hash, hashInviteToken(b.invite.token), '거절되면 초대는 그대로 남는다');
  assert.equal((await database.redeemOwnerInvite(b.invite.token, kakao())).status, 'linked');
});

test('앱 역할은 초대 칸을 직접 읽거나 고칠 수 없고 함수로만 쓴다', async () => {
  for (const sql of ['SELECT invite_token_hash FROM crm.shop_member', 'SELECT * FROM crm.shop_member',
    'UPDATE crm.shop_member SET invite_expires_at = now()', "UPDATE crm.shop_member SET kakao_user_id = '1'"]) {
    await assert.rejects(database.withShop(created[0], (tx) => tx.query(sql)), { code: '42501' });
  }
});

// 로컬·CI의 표 주인(bv_local)은 슈퍼유저라 RLS를 건너뛴다. 운영 DB(RDS)의 주인은 슈퍼유저가 아니므로,
// 트랜잭션 안에서 함수 주인을 RLS를 받는 역할로 바꿔 정책(redeem_invite_lookup·membership_scope·event_log shop_scope)만으로 동작하는지 본다.
test('함수 주인이 슈퍼유저가 아니어도(RLS를 받아도) 초대를 쓸 수 있다', async () => {
  const { shopId, invite } = await open();
  const role = `bv_a1_owner_${process.pid}`;
  const kakaoId = kakao();
  await admin.query('BEGIN');
  try {
    await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA crm TO ${role}`);
    await admin.query(`GRANT SELECT, UPDATE ON crm.shop_member TO ${role}`);
    await admin.query(`GRANT INSERT ON crm.event_log TO ${role}`);
    // 정의자만 코드 해시로 찾는 정책(052 redeem_invite_lookup)은 마이그레이션 역할에 걸려 있다. 바꾼 주인에게도 같은 정책을 준다.
    await admin.query(`CREATE POLICY redeem_invite_lookup_test ON crm.shop_member TO ${role}
      USING (invite_token_hash = decode(nullif(current_setting('app.invite_token_hash', true), ''), 'hex'))`);
    await admin.query(`ALTER FUNCTION crm.redeem_owner_invite(bytea, text) OWNER TO ${role}`);
    await admin.query('SET LOCAL ROLE bv_app');
    const { rows: [row] } = await admin.query('SELECT * FROM crm.redeem_owner_invite($1, $2)', [hashInviteToken(invite.token), kakaoId]);
    assert.equal(row.result, 'linked');
    assert.equal(row.owner_shop_id, shopId);
    await admin.query('RESET ROLE');
    const { rows: [seat] } = await admin.query('SELECT kakao_user_id FROM crm.shop_member WHERE shop_id = $1', [shopId]);
    assert.equal(seat.kakao_user_id, kakaoId);
  } finally {
    await admin.query('ROLLBACK');
  }
});
