import type { AppDeviceListResponse, AppPairingCodeResponse, AppSessionResponse } from '@bv/contracts';
import { Body, Controller, Get, Header, HttpCode, Post, Req, UseFilters } from '@nestjs/common';
import { createHash, randomInt } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { ApiError } from '../common/api-error';
import { EnvelopeExceptionFilter } from '../common/api-exception.filter';
import { requireOwnerRequest } from '../common/owner-shop.guard';
import { DatabaseService } from '../database.service';
import { requireSameOrigin } from '../owner-auth.controller';
import { APP_SESSION_SECONDS, hashSessionToken, newSessionToken } from '../owner-session';

/**
 * 앱 연결 코드 로그인(M2-R8, D-134·D-140, 설계 35). 웹 원장이 8자리 코드를 만들고, 앱이 그 코드로 앱 세션(Bearer)을 받는다.
 * 처음부터 공통 응답만 쓰는 경로다(api-rules R4). 두 경로 모두 Idempotency-Key로 응답을 다시 주지 않는다 —
 * 코드·토큰 원문을 멱등 저장소에 남기지 않으려는 것이다(R6 예외). 응답을 잃으면 원장이 코드를 새로 만든다.
 */
@Controller('api/auth')
@UseFilters(EnvelopeExceptionFilter)
export class AppAuthController {
  constructor(private readonly database: DatabaseService) {}

  /** 웹(쿠키) 원장만 만든다. 원장 자리마다 살아 있는 코드는 하나라, 새로 만들면 옛 코드는 무효다. 동의 전에도 만든다(D-131: 동의는 앱에서). */
  @Post('app-pairing-codes')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async createPairingCode(@Req() request: IncomingMessage): Promise<AppPairingCodeResponse> {
    if (request.headers.authorization !== undefined) {
      throw new ApiError(403, 'FORBIDDEN', '연결 코드는 웹 설정에서 만들 수 있어요.');
    }
    requireSameOrigin(request);
    const { userId, shopId } = await requireOwnerRequest(this.database, request);
    // 코드 해시는 전역 UNIQUE다. 1억 칸이라 겹칠 일은 드물지만, 겹치면 새 코드로 몇 번 더 해 본다.
    for (let attempt = 0; ; attempt += 1) {
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      try {
        const expiresAt = await this.database.withShop(shopId, async (client) => {
          const { rows: [row] } = await client.query<{ pairing_expires_at: Date }>(`
            UPDATE crm.shop_member SET pairing_code_hash = $3, pairing_expires_at = clock_timestamp() + interval '10 minutes'
             WHERE shop_id = $1 AND user_id = $2
            RETURNING pairing_expires_at`, [shopId, userId, hashCode(code)]);
          return row?.pairing_expires_at;
        });
        if (!expiresAt) throw new ApiError(401, 'UNAUTHENTICATED', '다시 로그인해 주세요.');
        return { success: true, data: { appPairingCode: { code, expiresAt: expiresAt.toISOString() } }, error: null };
      } catch (error) {
        if (attempt < 2 && (error as { code?: string }).code === '23505') continue;
        throw error;
      }
    }
  }

  /** 지금 연결된 폰. 웹이 코드를 띄운 채 "연결됐어요"로 바꾸고, 자료가 들어오는지 보이는 데 쓴다. 손님 글·번호는 싣지 않는다. */
  @Get('app-devices')
  @Header('Cache-Control', 'no-store')
  async listAppDevices(@Req() request: IncomingMessage): Promise<AppDeviceListResponse> {
    if (request.headers.authorization !== undefined) {
      throw new ApiError(403, 'FORBIDDEN', '연결된 폰은 웹 설정에서 볼 수 있어요.');
    }
    const { shopId } = await requireOwnerRequest(this.database, request);
    const { rows } = await this.database.withShop(shopId, (client) => client.query<{
      id: string; app_version: string; connected_at: Date; last_seen_at: Date; last_contact_at: Date | null;
    }>(`
      SELECT d.id, d.app_version, s.created_at AS connected_at, greatest(d.heartbeat_at, s.last_used_at) AS last_seen_at,
             (SELECT max(c.received_at) FROM crm.inbound_contact c WHERE c.shop_id = $1 AND c.session_id = s.id) AS last_contact_at
        FROM crm.app_device d
        JOIN crm.owner_session s ON s.shop_id = d.shop_id AND s.id = d.session_id
       WHERE d.shop_id = $1 AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
       ORDER BY s.created_at DESC, d.id LIMIT 20`, [shopId]));
    return {
      success: true,
      data: {
        appDevices: rows.map((row) => ({
          id: row.id, appVersion: row.app_version, connectedAt: row.connected_at.toISOString(),
          lastSeenAt: row.last_seen_at.toISOString(), lastContactReceivedAt: row.last_contact_at?.toISOString() ?? null,
        })),
      },
      error: null,
    };
  }

  /**
   * 로그인 전 요청(Bearer 없음). 코드를 한 번 쓰고 앱 세션과 기기 줄을 만든다.
   * 같은 매장에 같은 installId 기기가 있으면 그 기기의 옛 앱 세션을 끊는다(D-140). 다른 기기·웹은 그대로다.
   */
  @Post('app-sessions')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async createAppSession(@Req() request: IncomingMessage, @Body() body: unknown): Promise<AppSessionResponse> {
    const client = clientAddress(request);
    if (pairingLimiter.locked(client)) throw pairingLocked();
    const input = parseSessionRequest(body);
    if (!/^[0-9]{8}$/.test(input.code)) throw pairingLimiter.fail(client);

    // 코드를 쓰는 것과 세션·기기 줄을 만드는 것은 한 트랜잭션이다(067) — 뒤가 실패하면 코드도 되살아난다.
    // 코드를 비운 원장 자리 줄(매장마다 하나)은 커밋까지 잠겨, 새 코드 만들기와 다음 연결은 이 연결이 끝난 뒤에 돈다.
    const token = newSessionToken();
    const created = await this.database.redeemAppPairingCode(hashCode(input.code), async (db, owner) => {
      const { rows: [session] } = await db.query<{ id: string; expires_at: Date }>(`
        INSERT INTO crm.owner_session (shop_id, user_id, surface, token_hash, expires_at)
        VALUES ($1, $2, 'app', $3, clock_timestamp() + make_interval(secs => $4))
        RETURNING id, expires_at`, [owner.shopId, owner.userId, hashSessionToken(token), APP_SESSION_SECONDS]);
      const { rows: [previous] } = await db.query<{ session_id: string }>(
        'SELECT session_id FROM crm.app_device WHERE shop_id = $1 AND install_id = $2 FOR UPDATE', [owner.shopId, input.installId]);
      const { rows: [device] } = await db.query<{ id: string }>(`
        INSERT INTO crm.app_device (shop_id, session_id, install_id, edition, app_version, version_code, os_release)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (shop_id, install_id) DO UPDATE
           SET session_id = EXCLUDED.session_id, edition = EXCLUDED.edition, app_version = EXCLUDED.app_version,
               version_code = EXCLUDED.version_code, os_release = EXCLUDED.os_release
        RETURNING id`, // version·updated_at은 DB 트리거가 올린다(061)
      [owner.shopId, session!.id, input.installId, input.edition, input.appVersion, input.versionCode, input.osRelease]);
      // ASSUMPTION: 같은 기기 다시 연결의 폐기 이유는 기존 'logout'을 쓴다(설계 35 D7, 새 마이그레이션 없음).
      if (previous) {
        await db.query(`
          UPDATE crm.owner_session SET revoked_at = clock_timestamp(), revoke_reason = 'logout'
           WHERE shop_id = $1 AND id = $2 AND revoked_at IS NULL`, [owner.shopId, previous.session_id]);
      }
      return { deviceId: device!.id, expiresAt: session!.expires_at };
    });
    if (!created) throw pairingLimiter.fail(client);
    pairingLimiter.succeed(client);
    return {
      success: true,
      data: { appSession: { token, expiresAt: created.expiresAt.toISOString(), deviceId: created.deviceId } },
      error: null,
    };
  }
}

function hashCode(code: string): Buffer {
  return createHash('sha256').update(code).digest();
}

interface SessionRequest {
  code: string; installId: string; edition: 'full' | 'play' | 'mini';
  appVersion: string; versionCode: number; osRelease: string | null;
}

/** 형식은 DB 검사(057)와 같게 먼저 본다 — DB에서 23514로 터지면 코드만 쓰이고 500이 된다. */
export function parseSessionRequest(body: unknown): SessionRequest {
  const b = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const fields: { field: string; code: string }[] = [];
  const check = (field: string, ok: boolean) => { if (!ok) fields.push({ field, code: 'INVALID' }); };
  check('code', typeof b.code === 'string');
  check('installId', typeof b.installId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(b.installId));
  check('edition', b.edition === 'full' || b.edition === 'play' || b.edition === 'mini');
  check('appVersion', typeof b.appVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(b.appVersion));
  check('versionCode', Number.isInteger(b.versionCode) && (b.versionCode as number) > 0 && (b.versionCode as number) <= 2_147_483_647);
  check('osRelease', b.osRelease === undefined || b.osRelease === null
    || (typeof b.osRelease === 'string' && b.osRelease.length >= 1 && b.osRelease.length <= 40));
  if (fields.length) throw new ApiError(422, 'VALIDATION_FAILED', '입력값을 확인해 주세요.', { fields });
  return {
    code: b.code as string, installId: b.installId as string, edition: b.edition as SessionRequest['edition'],
    appVersion: b.appVersion as string, versionCode: b.versionCode as number, osRelease: (b.osRelease as string | undefined) ?? null,
  };
}

function pairingLocked(): ApiError<'PAIRING_LOCKED'> {
  return new ApiError(429, 'PAIRING_LOCKED', '연결 코드를 여러 번 틀렸어요. 15분 뒤에 다시 해 주세요.');
}

/**
 * 프록시(Caddy) 뒤라 소켓 주소는 늘 프록시다. Caddy가 붙인 맨 오른쪽 X-Forwarded-For가 실제 접속 주소다(왼쪽은 손님이 꾸밀 수 있다).
 * installId는 앱이 마음대로 바꿀 수 있어 잠금 열쇠로 쓰지 않는다.
 */
export function clientAddress(request: IncomingMessage): string {
  const forwarded = request.headers['x-forwarded-for'];
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').pop()?.trim();
  return last || request.socket?.remoteAddress || 'unknown';
}

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

/** 접속 주소마다 15분 동안 5번 틀리면 잠근다. shortcut: 서버 한 대의 메모리에 센다(ADR-0007), 서버가 여러 대가 되면 DB로 옮긴다. */
export class PairingLimiter {
  private readonly failures = new Map<string, { count: number; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  locked(key: string): boolean {
    const entry = this.failures.get(key);
    return entry !== undefined && entry.count >= MAX_FAILURES && this.now() < entry.until;
  }

  fail(key: string): ApiError<'PAIRING_LOCKED' | 'PAIRING_INVALID'> {
    const now = this.now();
    const entry = this.failures.get(key);
    if (!entry || now >= entry.until) {
      if (this.failures.size >= 10_000) for (const [k, v] of this.failures) if (now >= v.until) this.failures.delete(k);
      this.failures.set(key, { count: 1, until: now + LOCK_MS });
    } else {
      entry.count += 1;
    }
    return this.locked(key) ? pairingLocked() : new ApiError(401, 'PAIRING_INVALID', '연결 코드가 맞지 않거나 시간이 지났어요. 웹에서 새 코드를 받아 주세요.');
  }

  succeed(key: string): void {
    this.failures.delete(key);
  }
}

const pairingLimiter = new PairingLimiter();
