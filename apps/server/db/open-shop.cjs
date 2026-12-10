// A1 매장 열기 운영 명령(M01 O-3). 운영자만 서버에서 돌린다(bv_provision 접속, ADR-0007 SSM 세션).
//   pnpm --filter @bv/server shop:open --name "매장 이름" [--owner-phone 010-0000-0000]   (원장 연락 번호: 문자 꼬리말, 비면 문자 안 나감)
//   pnpm --filter @bv/server shop:open --reissue <매장 ID>   (초대 만료·분실 때 다시 발급)
//   pnpm --filter @bv/server shop:open --consent <매장 ID>   (대면 서명 받은 매장의 원장 동의 기록, D-131 전환기)
//     동의 문구는 서버와 같은 BV_OWNER_CONSENT_VERSION·BV_OWNER_CONSENT_TEXT로 정한다.
// 습관대로 `shop:open -- --name …`처럼 `--`를 넣어도 pnpm이 그대로 넘기므로, 맨 앞 `--` 하나는 건너뛴다.
// 초대 코드는 화면에 한 번만 나온다. 로그·채팅에 붙이지 말고 원장에게 직접 전한다.
const { parseArgs } = require('node:util');
const { Client } = require('pg');
const { openShop, recordOperatorConsent, reissueOwnerInvite } = require('../dist/provisioning/open-shop.js');
const { ownerConsent } = require('../dist/owner-session.js');

async function inTransaction(client, run) {
  await client.query('BEGIN');
  try {
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

// 원장에게 줄 링크. 콜백 주소(KAKAO_REDIRECT_URI)와 같은 출처의 로그인 시작 주소에 초대 코드를 붙인다.
function inviteLink(token) {
  const redirect = process.env.KAKAO_REDIRECT_URI;
  if (!redirect) return null;
  const url = new URL('/api/auth/kakao/start', new URL(redirect).origin);
  url.searchParams.set('invite', token);
  return url.href;
}

function printInvite(invite) {
  console.log(`invite_token: ${invite.token}`);
  const link = inviteLink(invite.token);
  if (link) console.log(`invite_link: ${link}`);
  console.log(`expires_at: ${invite.expiresAt.toISOString()}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const { values } = parseArgs({ args, options: { name: { type: 'string' }, reissue: { type: 'string' }, consent: { type: 'string' }, 'owner-phone': { type: 'string' } } });
  if ([values.name, values.reissue, values.consent].filter((value) => value !== undefined).length !== 1) {
    throw new Error('Pass exactly one of --name "<shop name>", --reissue <shop id> or --consent <shop id>');
  }
  // 서버가 원장에게 보여 주는 동의 판과 같아야 서버 동의 검사를 통과한다. 접속 전에 확인한다.
  const consent = values.consent === undefined ? null : ownerConsent();
  if (values.consent !== undefined && !consent) throw new Error('Set BV_OWNER_CONSENT_VERSION and BV_OWNER_CONSENT_TEXT first');
  const url = process.env.DATABASE_PROVISION_URL;
  if (!url) throw new Error('Set DATABASE_PROVISION_URL first');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const { rows: [role] } = await client.query(`
      SELECT pg_has_role(current_user, 'bv_provision', 'MEMBER') AS provision, rolsuper, rolbypassrls
        FROM pg_roles WHERE rolname = current_user`);
    if (!role?.provision || role.rolsuper || role.rolbypassrls) {
      throw new Error('DATABASE_PROVISION_URL must log in as a bv_provision member without superuser or BYPASSRLS');
    }
    if (values['owner-phone'] !== undefined && values.name === undefined) throw new Error('--owner-phone goes with --name');
    if (values.name !== undefined) {
      const { shopId, invite } = await inTransaction(client, (tx) => openShop(tx, { name: values.name, ownerContactPhone: values['owner-phone'] }));
      console.log(`shop_id: ${shopId}`);
      printInvite(invite);
    } else if (values.reissue !== undefined) {
      printInvite(await inTransaction(client, (tx) => reissueOwnerInvite(tx, values.reissue)));
    } else {
      const result = await inTransaction(client, (tx) => recordOperatorConsent(tx, values.consent, consent));
      console.log(`consent: ${result.recorded ? 'recorded' : 'already_recorded'}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
});
