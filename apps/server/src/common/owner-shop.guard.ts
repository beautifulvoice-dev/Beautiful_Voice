import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { DatabaseService } from '../database.service';
import { APP_SESSION_PURPOSE, authConfig, ownerConsent, readCookie, SESSION_COOKIE, verifyCookie } from '../owner-session';
import { ApiError } from './api-error';
import type { SourceChannel } from './source-channel';

// 로그인한 원장의 매장을 확인한다. 쿠키 서명·만료를 보고, 지금도 그 매장 소속인지 DB에서 다시 확인한다.
export async function requireOwnerShop(database: DatabaseService, request: IncomingMessage): Promise<string> {
  const identity = await requireOwnerIdentity(database, request);
  await requireOwnerConsent(database, identity.userId);
  return identity.shopId;
}

async function requireOwnerConsent(database: DatabaseService, userId: string): Promise<void> {
  const consent = ownerConsent();
  if (consent && !await database.ownerConsentAccepted(userId, consent.version)) {
    throw new ApiError(403, 'OWNER_CONSENT_REQUIRED', '매장을 열려면 먼저 동의해 주세요.');
  }
}

interface OwnerIdentity {
  userId: string;
  shopId: string;
}

export type OwnerSessionRequest = IncomingMessage & { ownerSession: OwnerIdentity };

/** 인증 종류(설계 22 D8): 웹 쿠키 = web, 앱 Bearer = app. 세 가드가 모두 요청에 남긴다. */
export type OwnerSurface = 'web' | 'app';
type SurfaceRequest = IncomingMessage & { ownerSurface?: OwnerSurface };

type ShopAliasRequest = OwnerSessionRequest & SurfaceRequest & {
  params?: { shopId?: string };
  ownerShopId?: string;
  fingerprintAsLegacy?: boolean;
};

export const OwnerShopId = createParamDecorator((_data: unknown, context: ExecutionContext): string => {
  return context.switchToHttp().getRequest<{ ownerShopId: string }>().ownerShopId;
});

/**
 * 손 입력의 출처(M12-R8, 설계 22 D8): 웹 쿠키 = web_manual, 앱 Bearer = app_manual.
 * 가드가 ownerSurface를 남기지 않았으면 가드를 빠뜨린 것이다 — 조용히 web_manual을 고르지 않고 500(D5와 같은 이유).
 */
export function manualSourceOf(request: { ownerSurface?: OwnerSurface }): SourceChannel {
  if (!request.ownerSurface) throw new Error('ownerSurface missing: guard did not record the auth surface');
  return request.ownerSurface === 'app' ? 'app_manual' : 'web_manual';
}

export const ManualSource = createParamDecorator((_data: unknown, context: ExecutionContext): SourceChannel => {
  return manualSourceOf(context.switchToHttp().getRequest<SurfaceRequest>());
});

export function requireOwnerIdentity(database: DatabaseService, request: IncomingMessage): Promise<OwnerIdentity> {
  return verifyOwnerIdentity(database, readCookie(request.headers.cookie, SESSION_COOKIE), 'owner-session');
}

async function verifyOwnerIdentity(database: DatabaseService, token: string, purpose: string): Promise<OwnerIdentity> {
  if (!token) throw unauthorized();
  const config = authConfig();
  if (!config) throw new ApiError(503, 'AUTH_UNAVAILABLE', '로그인을 사용할 수 없습니다.');
  const session = verifyCookie(config.key, purpose, token);
  if (!session) throw unauthorized();
  const [userId, shopId] = session.split(':');
  if (!userId || !shopId || await database.findOwnerShop(userId) !== shopId) throw unauthorized();
  return { userId, shopId };
}

// 세션 기준 경로의 컨트롤러는 검증된 req.ownerSession으로 매장을 정한다.
@Injectable()
export class OwnerSessionGuard implements CanActivate {
  constructor(protected readonly database: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SurfaceRequest & { ownerSession?: OwnerIdentity }>();
    const authorization = request.headers.authorization;
    if ((request.headersDistinct?.authorization?.length ?? 0) > 1) throw unauthorized();

    const identity = authorization === undefined
      ? await requireOwnerIdentity(this.database, request)
      : await verifyOwnerIdentity(this.database, /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] ?? '', APP_SESSION_PURPOSE);
    await requireOwnerConsent(this.database, identity.userId);
    request.ownerSession = identity;
    request.ownerSurface = authorization === undefined ? 'web' : 'app';
    return true;
  }
}

export function shopNotFound(): ApiError<'SHOP_NOT_FOUND'> {
  return new ApiError(404, 'SHOP_NOT_FOUND', '매장을 찾을 수 없습니다.');
}

function unauthorized(): ApiError<'UNAUTHENTICATED'> {
  return new ApiError(401, 'UNAUTHENTICATED', '다시 로그인해 주세요.');
}

// `/api/shops/:shopId/…` 경로 전용. 경로의 shopId가 로그인한 원장의 매장이 아니면 404 —
// 403이면 "그 매장이 있다"는 사실이 새므로 존재 여부까지 숨긴다(#42 계약).
// 이 가드를 통과한 뒤에는 컨트롤러가 경로의 shopId를 그대로 써도 된다.
@Injectable()
export class OwnerShopGuard implements CanActivate {
  constructor(private readonly database: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SurfaceRequest & { params?: Record<string, string> }>();
    const shopId = await requireOwnerShop(this.database, request);
    if (request.params?.shopId !== shopId) throw shopNotFound();
    request.ownerSurface = 'web'; // 옛 주소는 쿠키만 받는다.
    return true;
  }
}

// 기존 경로는 여전히 쿠키 인증과 경로 매장 일치가 필요하다.
@Injectable()
export class OwnerShopAliasGuard extends OwnerSessionGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ShopAliasRequest>();
    if (request.params?.shopId === undefined) {
      await super.canActivate(context);
      request.ownerShopId = request.ownerSession.shopId;
      request.fingerprintAsLegacy = true;
    } else {
      const shopId = await requireOwnerShop(this.database, request);
      if (request.params.shopId !== shopId) throw shopNotFound();
      request.ownerShopId = shopId;
      request.ownerSurface = 'web'; // 옛 주소는 쿠키만 받는다.
    }
    return true;
  }
}
