import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { normalizePhone } from '@bv/customers';
import type { ClientBase } from 'pg';

/** 초대 유효 기간 7일(정본 D-128). 지나면 운영자가 다시 발급한다. */
export const INVITE_DAYS = 7;
/** 매장 이름은 60자 이하(정본 D-128). */
export const SHOP_NAME_MAX = 60;

export type ProvisionErrorCode = 'INVALID_SHOP_NAME' | 'INVALID_OWNER_CONTACT_PHONE' | 'SHOP_NOT_FOUND' | 'OWNER_ALREADY_LINKED';

export class ProvisionError extends Error {
  constructor(readonly code: ProvisionErrorCode) {
    super(code);
    this.name = 'ProvisionError';
  }
}

export interface OwnerInvite {
  /** 원장에게 한 번만 보여 주는 원문. DB에는 해시만 남는다. */
  token: string;
  expiresAt: Date;
}

export interface OpenedShop {
  shopId: string;
  invite: OwnerInvite;
}

/**
 * A1 매장 열기(M01 O-3). 호출한 쪽이 bv_provision 역할의 한 트랜잭션 안에서 부른다 — 중간에 실패하면 하나도 남지 않는다.
 * 매장 설정은 crm.shop의 칸이라 기본값으로 함께 생긴다(045). 메뉴·영업시간은 원장이 웹 설정에서 넣는다.
 * 원장 연락 번호는 매장을 열 때 함께 넣는다(정본 M1-R2, 권장). 빼면 비어 있고, 원장이 웹에서 채울 때까지 문자가 나가지 않는다(D-73).
 */
export async function openShop(client: ClientBase, input: { name: string; ownerContactPhone?: string }): Promise<OpenedShop> {
  const name = input.name.trim();
  if (name === '' || name.length > SHOP_NAME_MAX) throw new ProvisionError('INVALID_SHOP_NAME');
  const phone = input.ownerContactPhone === undefined ? null : normalizePhone(input.ownerContactPhone);
  if (phone && !phone.ok) throw new ProvisionError('INVALID_OWNER_CONTACT_PHONE');

  const { rows: [shop] } = await client.query<{ id: string }>(
    'INSERT INTO crm.shop (name) VALUES ($1) RETURNING id', [name]);
  const shopId = shop!.id;
  // 원장 자리. 카카오 ID는 초대를 쓸 때(A1-2) 묶는다.
  await client.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2)', [shopId, randomUUID()]);
  // 문자 양식 표는 매장 범위(app.shop_id) 정책만 있다. 이 트랜잭션 안에서만 새 매장으로 둔다.
  await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
  await client.query(`
    INSERT INTO crm.sms_templates (shop_id, template_key, body)
    SELECT $1, template_key, body FROM crm.default_sms_templates()`, [shopId]);
  if (phone?.ok) {
    await client.query('UPDATE crm.shop SET owner_contact_phone = $2 WHERE id = $1', [shopId, phone.phone]);
  }
  return { shopId, invite: await issueInvite(client, shopId) };
}

/** 초대를 다시 발급한다(만료·분실). 이전 초대는 무효가 된다. 원장이 이미 연결됐으면 거절한다. */
export async function reissueOwnerInvite(client: ClientBase, shopId: string): Promise<OwnerInvite> {
  const { rows: [owner] } = await client.query<{ kakao_user_id: string | null }>(`
    SELECT membership.kakao_user_id
      FROM crm.shop JOIN crm.shop_member membership ON membership.shop_id = shop.id
     WHERE shop.id = $1`, [shopId]);
  if (!owner) throw new ProvisionError('SHOP_NOT_FOUND');
  if (owner.kakao_user_id !== null) throw new ProvisionError('OWNER_ALREADY_LINKED');
  // 원장 자리의 초대 칸을 덮어쓰므로 이전 초대는 저절로 무효가 된다(052). 무효가 된 사실은 영구 줄로 남긴다.
  await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
  await client.query(`
    INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, expires_at)
    SELECT shop_id, $2, 'owner_invite', 'revoked', 'operator', NULL FROM crm.shop_member
     WHERE shop_id = $1 AND invite_expires_at IS NOT NULL`, [shopId, randomUUID()]);
  return issueInvite(client, shopId);
}

/** 초대 코드 모양: 32바이트 base64url(43자). 카카오로 보내기 전에 모양부터 거른다. */
export function isInviteToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** A1-2 초대 쓰기 결과(DB 함수 crm.redeem_owner_invite). */
export type OwnerInviteResult =
  | { status: 'linked'; owner: { userId: string; shopId: string } }
  | { status: 'invalid' | 'expired' | 'kakao_in_use' };

export function hashInviteToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

async function issueInvite(client: ClientBase, shopId: string): Promise<OwnerInvite> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
  await client.query('UPDATE crm.shop_member SET invite_token_hash = $2, invite_expires_at = $3 WHERE shop_id = $1',
    [shopId, hashInviteToken(token), expiresAt]);
  return { token, expiresAt };
}

export interface RecordedConsent {
  userId: string;
  /** false면 같은 판의 동의가 이미 있어 새로 남기지 않았다(다시 돌려도 안전). */
  recorded: boolean;
}

/**
 * D-131 전환기 동의 기록. 대면 서명을 받은 매장의 원장 동의를 운영자가 서버에 남긴다(source operator).
 * 원장이 초대를 쓰기 전에도 원장 자리(user_id)가 있으므로 매장을 연 직후 바로 기록할 수 있다.
 * ASSUMPTION: 서버가 지금 보여 주는 동의 판(BV_OWNER_CONSENT_*)으로 기록한다. 대면 서명 문서는 서버 밖에 보관한다(D-08).
 */
export async function recordOperatorConsent(
  client: ClientBase, shopId: string, consent: { version: string; text: string },
): Promise<RecordedConsent> {
  const { rows: [owner] } = await client.query<{ user_id: string }>(`
    SELECT membership.user_id
      FROM crm.shop JOIN crm.shop_member membership ON membership.shop_id = shop.id
     WHERE shop.id = $1`, [shopId]);
  if (!owner) throw new ProvisionError('SHOP_NOT_FOUND');
  // 동의는 공통 기록에 영구 보관한다(052). 같은 매장·같은 판은 한 번만(event_log_one_consent_per_version).
  await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
  const { rowCount } = await client.query(`
    INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, detail, expires_at)
    VALUES ($1, $2, 'owner_consent', 'accepted', 'operator', jsonb_build_object('version', $3::text, 'text', $4::text), NULL)
    ON CONFLICT DO NOTHING`, [shopId, randomUUID(), consent.version, consent.text]);
  return { userId: owner.user_id, recorded: rowCount === 1 };
}
