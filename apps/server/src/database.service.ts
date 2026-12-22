import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Pool, type PoolClient, type QueryConfig } from 'pg';
import {
  APP_SESSION_SECONDS, hashSessionToken, isSessionToken, newSessionToken, SESSION_SECONDS, SESSION_TOUCH_SECONDS, type SessionSurface,
} from './owner-session';
import { hashInviteToken, isInviteToken, type OwnerInviteResult } from './provisioning/open-shop';

export interface OwnerSessionCreated {
  token: string;
  sessionId: string;
  expiresAt: Date;
}

export interface OwnerSessionResolved {
  sessionId: string;
  userId: string;
  shopId: string;
  surface: SessionSurface;
  expiresAt: Date;
}

const roleUrls = {
  bv_app: 'DATABASE_URL',
  bv_ai_executor: 'DATABASE_AI_EXECUTOR_URL',
  bv_ops: 'DATABASE_SUPERVISION_URL',
  bv_provision: 'DATABASE_PROVISION_URL',
  bv_system: 'DATABASE_SYSTEM_URL',
} as const;
type CrmRole = keyof typeof roleUrls;

// 느린 문장이나 끊긴 연결이 풀의 연결을 끝없이 붙잡지 않게 한다. 연결마다 붙으므로 마이그레이션(migrate.cjs, 따로 연결)에는 걸리지 않는다.
// - 문장 30초: 매장 쓰기 잠금을 기다리는 시간도 들어간다. 넘으면 PostgreSQL이 그 문장만 취소한다(57014) → 되돌리고 오류로 끝난다.
// - 응답 35초: 서버까지의 길이 조용히 끊겨 취소 답도 못 받는 경우. 그 연결은 버린다.
// - 트랜잭션을 열어 둔 채 쉬기 60초: 트랜잭션 안에서 바깥(S3 녹음 저장, 45초 제한)을 기다리는 동안보다 길게 둔다.
const CONNECTION_LIMITS = {
  connectionTimeoutMillis: 5_000, keepAlive: true,
  statement_timeout: 30_000, query_timeout: 35_000, idle_in_transaction_session_timeout: 60_000,
} as const;
/** 상태 확인이 기다리는 시간. 컨테이너 헬스 체크 제한(3초)보다 짧게. */
const PING_TIMEOUT_MS = 2_000;

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pools = new Map<CrmRole, Pool>();
  private pinging: Promise<unknown> | null = null;

  constructor() {
    for (const role of Object.keys(roleUrls) as CrmRole[]) {
      const connectionString = process.env[roleUrls[role]];
      if (connectionString) this.pools.set(role, new Pool({ connectionString, ...CONNECTION_LIMITS }));
    }
  }

  async onModuleInit(): Promise<void> {
    if (!this.pools.has('bv_app') && process.env.NODE_ENV === 'production') {
      throw new Error('DATABASE_URL is required');
    }

    try {
      for (const [role, pool] of this.pools) {
        pool.on('error', () => this.logger.warn('An idle database connection failed'));
        const { rows: [result] } = await pool.query<{ allowed: boolean }>(`
        SELECT pg_has_role(current_user, $1::name, 'USAGE')
          AND NOT pg_has_role(current_user, n.nspowner, 'MEMBER')
          AND NOT EXISTS (
            SELECT FROM pg_roles AS r
            WHERE (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
                OR r.rolname IN ('rds_superuser', 'pg_read_all_data', 'pg_write_all_data')
                OR (r.rolname = ANY ($2::name[]) AND r.rolname <> $1::name))
              AND pg_has_role(current_user, r.oid, 'MEMBER')
          ) AS allowed
        FROM pg_namespace AS n
        WHERE n.nspname = 'crm'
        `, [role, Object.keys(roleUrls)]);
        if (!result?.allowed) throw new Error('An unprivileged CRM application role is required');
      }
    } catch (error) {
      await this.onModuleDestroy();
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(pools.map((pool) => pool.end()));
  }

  /**
   * 앱 역할로 DB가 답하는지 본다. 풀이 꽉 찼거나 2초 안에 답이 없으면 던진다.
   * 공개 주소에서 부르므로 확인 문장은 한 번에 하나만 돌려 함께 기다리고, 2초에 끊어 그 연결을 버린다 — 반복 호출이 풀을 차지하지 않게.
   */
  async ping(): Promise<void> {
    const pool = this.pools.get('bv_app');
    if (!pool) throw new Error('DATABASE_URL is required');
    const query: QueryConfig & { query_timeout: number } = { text: 'SELECT 1', query_timeout: PING_TIMEOUT_MS };
    this.pinging ??= pool.query(query).finally(() => { this.pinging = null; });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Database ping timed out')), PING_TIMEOUT_MS); });
    try {
      await Promise.race([this.pinging, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // shopId comes from authenticated membership, never directly from request input.
  async withShop<T>(shopId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withScopedRole('bv_app', shopId, run);
  }

  async withAiExecutor<T>(assignedShopId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withScopedRole('bv_ai_executor', assignedShopId, run);
  }

  async withSupervisor<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.inTransaction(run, 'bv_ops');
  }

  async withProvisioner<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.inTransaction(run, 'bv_provision');
  }

  async withSystem<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.inTransaction(run, 'bv_system');
  }

  private async withScopedRole<T>(
    role: 'bv_app' | 'bv_ai_executor', shopId: string, run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.inTransaction(async (client) => {
      await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [shopId]);
      return run(client);
    }, role);
  }

  /** 읽기 전용 한 스냅샷(REPEATABLE READ). 캘린더처럼 여러 조회를 한 시점으로 묶을 때 쓴다(설계 09 D5). */
  async withShopSnapshot<T>(shopId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.inTransaction(async (client) => {
      await client.query(`SELECT set_config('app.shop_id', $1::uuid::text, true)`, [shopId]);
      return run(client);
    }, 'bv_app', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  /**
   * 앱 연결 코드를 한 번 쓰고(057 정의자 함수, 067로 bv_app), 같은 트랜잭션에서 그 매장 범위로 run을 돈다.
   * 틀리거나 지났거나 이미 쓴 코드면 null. run이 실패하면 코드도 되살아난다.
   */
  async redeemAppPairingCode<T>(
    codeHash: Buffer, run: (client: PoolClient, owner: { shopId: string; userId: string }) => Promise<T>,
  ): Promise<T | null> {
    return this.inTransaction(async (client) => {
      const { rows: [row] } = await client.query<{ owner_shop_id: string; owner_user_id: string }>(
        'SELECT owner_shop_id, owner_user_id FROM crm.redeem_app_pairing_code($1)', [codeHash]);
      if (!row) return null;
      await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [row.owner_shop_id]);
      return run(client, { shopId: row.owner_shop_id, userId: row.owner_user_id });
    });
  }

  // Use only the internal user ID obtained after verifying the caller's identity.
  async findOwnerShop(authenticatedUserId: string): Promise<string | null> {
    return this.inTransaction(async (client) => {
      await client.query(`SELECT set_config('app.authenticated_user_id', $1::uuid::text, true)`, [authenticatedUserId]);
      const { rows } = await client.query<{ shop_id: string }>(
        `SELECT shop_id FROM crm.shop_member WHERE user_id = $1::uuid LIMIT 2`,
        [authenticatedUserId],
      );
      return rows.length === 1 ? rows[0].shop_id : null;
    });
  }

  // Use the ID returned by Kakao, never one supplied in a browser request.
  async findKakaoOwner(kakaoId: string): Promise<{ userId: string; shopId: string } | null> {
    return this.inTransaction(async (client) => {
      await client.query(`SELECT set_config('app.authenticated_kakao_id', $1, true)`, [kakaoId]);
      const { rows: [owner] } = await client.query<{ user_id: string; shop_id: string }>(
        'SELECT user_id, shop_id FROM crm.shop_member WHERE kakao_user_id = $1',
        [kakaoId],
      );
      return owner ? { userId: owner.user_id, shopId: owner.shop_id } : null;
    });
  }

  /**
   * A1-2 초대 링크 로그인. kakaoId는 카카오에서 받은 값만 넘긴다. 초대 원문은 해시로만 DB에 간다.
   * DB 함수(032)가 초대를 확인하고 원장 자리에 묶는다 — 앱 역할은 초대 표에 직접 권한이 없다.
   */
  async redeemOwnerInvite(token: string, kakaoId: string): Promise<OwnerInviteResult> {
    if (!isInviteToken(token)) return { status: 'invalid' };
    return this.inTransaction(async (client) => {
      const { rows: [row] } = await client.query<{ result: OwnerInviteResult['status']; owner_user_id: string | null; owner_shop_id: string | null }>(
        'SELECT result, owner_user_id, owner_shop_id FROM crm.redeem_owner_invite($1, $2)', [hashInviteToken(token), kakaoId]);
      if (row?.result === 'linked' && row.owner_user_id && row.owner_shop_id) {
        return { status: 'linked', owner: { userId: row.owner_user_id, shopId: row.owner_shop_id } };
      }
      return { status: row?.result === 'expired' || row?.result === 'kakao_in_use' ? row.result : 'invalid' };
    });
  }

  /**
   * S03 로그인 세션 하나를 만든다(M2-R8). 원장·매장은 카카오·초대·앱 로그인으로 확인한 값만 넘긴다.
   * 돌려준 token 원문은 클라이언트에만 주고, DB에는 해시만 남는다.
   */
  async createOwnerSession(owner: { userId: string; shopId: string }, surface: SessionSurface): Promise<OwnerSessionCreated> {
    const token = newSessionToken();
    const seconds = surface === 'app' ? APP_SESSION_SECONDS : SESSION_SECONDS;
    return this.withShop(owner.shopId, async (client) => {
      const { rows: [row] } = await client.query<{ id: string; expires_at: Date }>(`
        INSERT INTO crm.owner_session (shop_id, user_id, surface, token_hash, expires_at)
        VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5))
        RETURNING id, expires_at`, [owner.shopId, owner.userId, surface, hashSessionToken(token), seconds]);
      return { token, sessionId: row!.id, expiresAt: row!.expires_at };
    });
  }

  /**
   * 토큰으로 살아 있는 세션을 찾는다. 폐기·만료됐거나 그 원장이 더는 그 매장 소속이 아니면 null(→ 401).
   * 앱 세션은 마지막 사용 뒤 90일로 만료를 늘린다(D-134·D-141). 쓰기는 하루 한 번만 한다.
   */
  // 웹 쿠키는 web, 앱 Bearer는 app 세션만 찾는다. 종류가 다르면 사용 기록·연장 없이 null이다.
  async resolveOwnerSession(token: string, surface: SessionSurface): Promise<OwnerSessionResolved | null> {
    if (!isSessionToken(token)) return null;
    return this.inTransaction(async (client) => {
      await client.query("SELECT set_config('app.session_token_hash', $1, true)", [hashSessionToken(token).toString('hex')]);
      const { rows: [session] } = await client.query<{
        id: string; shop_id: string; user_id: string; surface: SessionSurface; expires_at: Date; stale: boolean;
      }>(`
        SELECT id, shop_id, user_id, surface, expires_at,
               last_used_at <= clock_timestamp() - make_interval(secs => $1) AS stale
          FROM crm.owner_session
         WHERE revoked_at IS NULL AND expires_at > clock_timestamp() AND surface = $2`, [SESSION_TOUCH_SECONDS, surface]);
      await client.query("SELECT set_config('app.session_token_hash', '', true)");
      if (!session) return null;

      await client.query("SELECT set_config('app.authenticated_user_id', $1::uuid::text, true)", [session.user_id]);
      const { rows: memberships } = await client.query<{ shop_id: string }>(
        'SELECT shop_id FROM crm.shop_member WHERE user_id = $1 LIMIT 2', [session.user_id]);
      if (memberships.length !== 1 || memberships[0]!.shop_id !== session.shop_id) return null;

      let expiresAt = session.expires_at;
      if (session.stale) {
        await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [session.shop_id]);
        const { rows: [touched] } = await client.query<{ expires_at: Date }>(`
          UPDATE crm.owner_session
             SET last_used_at = clock_timestamp(),
                 expires_at = CASE WHEN surface = 'app' THEN clock_timestamp() + make_interval(secs => $3) ELSE expires_at END
           WHERE shop_id = $1 AND id = $2 AND revoked_at IS NULL
           RETURNING expires_at`, [session.shop_id, session.id, APP_SESSION_SECONDS]);
        if (!touched) return null;
        expiresAt = touched.expires_at;
      }
      return { sessionId: session.id, userId: session.user_id, shopId: session.shop_id, surface: session.surface, expiresAt };
    });
  }

  /** 이 기기만 로그아웃. 이미 끊긴 세션이면 false. */
  async revokeOwnerSession(shopId: string, sessionId: string): Promise<boolean> {
    return this.withShop(shopId, async (client) => {
      const { rowCount } = await client.query(`
        UPDATE crm.owner_session SET revoked_at = clock_timestamp(), revoke_reason = 'logout'
         WHERE shop_id = $1 AND id = $2 AND revoked_at IS NULL`, [shopId, sessionId]);
      return rowCount === 1;
    });
  }

  /** 모든 기기 로그아웃(ST-M2-34): 그 매장의 살아 있는 웹·앱 세션을 모두 끊는다. 끊은 수를 돌려준다. */
  async revokeShopOwnerSessions(shopId: string): Promise<number> {
    return this.withShop(shopId, async (client) => {
      const { rowCount } = await client.query(`
        UPDATE crm.owner_session SET revoked_at = clock_timestamp(), revoke_reason = 'logout_all'
         WHERE shop_id = $1 AND revoked_at IS NULL`, [shopId]);
      return rowCount ?? 0;
    });
  }

  /** 원장 동의(052): 동의는 그 매장 공통 기록에 영구 보관한 줄이다. 매장은 로그인한 사용자의 원장 자리로 찾는다. */
  async ownerConsentAccepted(userId: string, version: string): Promise<boolean> {
    return this.inTransaction(async (client) => {
      const shopId = await this.consentShop(client, userId);
      if (!shopId) return false;
      const { rowCount } = await client.query(
        "SELECT 1 FROM crm.event_log WHERE shop_id = $1 AND event_type = 'owner_consent' AND detail->>'version' = $2",
        [shopId, version],
      );
      return rowCount === 1;
    });
  }

  async recordOwnerConsent(userId: string, consent: { version: string; text: string }): Promise<void> {
    await this.inTransaction(async (client) => {
      const shopId = await this.consentShop(client, userId);
      if (!shopId) throw new Error('owner seat not found');
      await client.query(`
        INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, detail, expires_at)
        VALUES ($1, $2, 'owner_consent', 'accepted', 'owner', jsonb_build_object('version', $3::text, 'text', $4::text), NULL)
        ON CONFLICT DO NOTHING`, [shopId, randomUUID(), consent.version, consent.text]);
    });
  }

  /** 로그인한 사용자의 원장 자리 매장을 찾고, 이 트랜잭션을 그 매장 범위로 둔다. */
  private async consentShop(client: PoolClient, userId: string): Promise<string | undefined> {
    await client.query("SELECT set_config('app.authenticated_user_id', $1::uuid::text, true)", [userId]);
    const { rows: [seat] } = await client.query<{ shop_id: string }>(
      'SELECT shop_id FROM crm.shop_member WHERE user_id = $1', [userId]);
    if (!seat) return undefined;
    await client.query("SELECT set_config('app.shop_id', $1, true)", [seat.shop_id]);
    return seat.shop_id;
  }

  private async inTransaction<T>(
    run: (client: PoolClient) => Promise<T>, role: CrmRole = 'bv_app', begin = 'BEGIN',
  ): Promise<T> {
    const pool = this.pools.get(role);
    if (!pool) throw new Error(`${roleUrls[role]} is required`);
    const client = await pool.connect();
    let discardClient = false;
    // 빌린 연결이 문장 사이에 끊기면 pg는 'error' 사건을 낸다. 듣는 곳이 없으면 프로세스가 통째로 죽는다(풀은 쉬는 연결만 듣는다).
    const onLost = () => {
      discardClient = true;
      this.logger.warn('A database connection was lost during a transaction');
    };
    client.on('error', onLost);
    try {
      await client.query(begin);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // 답을 못 받은 연결에는 ROLLBACK도 줄만 선다. 버리면 PostgreSQL이 되돌린다.
      if (error instanceof Error && error.message === 'Query read timeout') discardClient = true;
      if (!discardClient) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discardClient = true;
        }
      }
      throw error;
    } finally {
      client.off('error', onLost);
      client.release(discardClient);
    }
  }
}
