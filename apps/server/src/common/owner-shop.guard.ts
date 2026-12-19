import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { DatabaseService } from '../database.service';
import {
  APP_SESSION_PURPOSE, authConfig, isSessionToken, ownerConsent, readCookie, SESSION_COOKIE, verifyCookie,
} from '../owner-session';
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
  /** DB 세션(S03)이면 그 세션 ID. 전환기 서명 토큰이면 없다. */
  sessionId?: string;
}

export type OwnerSessionRequest = IncomingMessage & { ownerSession: OwnerIdentity };

/** 인증 종류(설계 22 D8): 웹 쿠키 = web, 앱 Bearer = app. 가드가 요청에 남긴다. */
export type OwnerSurface = 'web' | 'app';
type SurfaceRequest = IncomingMessage & { ownerSurface?: OwnerSurface };

type ShopSessionRequest = OwnerSessionRequest & SurfaceRequest & {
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
  return verifyOwnerToken(database, readCookie(request.headers.cookie, SESSION_COOKIE), 'web');
}

/** 웹 쿠키 또는 앱 Bearer로 원장을 확인한다. Authorization 헤더가 있으면 앱으로 본다(동의는 보지 않는다). */
export async function requireOwnerRequest(
  database: DatabaseService, request: IncomingMessage,
): Promise<OwnerIdentity & { surface: OwnerSurface }> {
  const authorization = request.headers.authorization;
  if ((request.headersDistinct?.authorization?.length ?? 0) > 1) throw unauthorized();
  if (authorization === undefined) return { ...await requireOwnerIdentity(database, request), surface: 'web' };
  const token = /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] ?? '';
  return { ...await verifyOwnerToken(database, token, 'app'), surface: 'app' };
}

async function verifyOwnerToken(database: DatabaseService, token: string, surface: OwnerSurface): Promise<OwnerIdentity> {
  if (!token) throw unauthorized();
  if (isSessionToken(token)) {
    // S03 DB 세션: 폐기·만료·소속 변경이면 null. 웹 쿠키 토큰을 Bearer로(또는 반대로) 쓰면 연장 없이 거절한다.
    const session = await database.resolveOwnerSession(token, surface);
    if (!session) throw unauthorized();
    return { userId: session.userId, shopId: session.shopId, sessionId: session.sessionId };
  }
  // 예전 서명 토큰은 DB에 줄이 없어 로그아웃으로 끊을 수 없다. 운영에서는 받지 않는다(모든 기기 로그아웃 즉시 차단, ST-M2-34).
  // 배포 때 예전 쿠키를 가진 원장은 한 번 다시 로그인한다. 테스트의 서명 토큰을 DB 세션으로 옮긴 뒤 이 길을 지운다.
  if (process.env.NODE_ENV === 'production') throw unauthorized();
  const config = authConfig();
  if (!config) throw new ApiError(503, 'AUTH_UNAVAILABLE', '로그인을 사용할 수 없습니다.');
  const session = verifyCookie(config.key, surface === 'web' ? 'owner-session' : APP_SESSION_PURPOSE, token);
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
    const { surface, ...identity } = await requireOwnerRequest(this.database, request);
    await requireOwnerConsent(this.database, identity.userId);
    request.ownerSession = identity;
    request.ownerSurface = surface;
    return true;
  }
}

/**
 * 앱만 부르는 주소(/api/app/*, #297). 웹 쿠키로는 403 — 웹 화면이 앱 수집을 흉내 내 올리지 못하게 한다.
 * 동의(D-131): 연결 먼저, 동의는 그 뒤. 인증된 앱 수집만 동의 검사에서 뺀다. 웹·일반 CRM(OwnerSessionGuard)은 그대로다.
 */
@Injectable()
export class AppSessionGuard extends OwnerSessionGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SurfaceRequest & { ownerSession?: OwnerIdentity }>();
    const { surface, ...identity } = await requireOwnerRequest(this.database, request);
    if (surface !== 'app') throw new ApiError(403, 'APP_SESSION_REQUIRED', '앱에서만 쓸 수 있어요.');
    request.ownerSession = identity;
    request.ownerSurface = surface;
    return true;
  }
}

export function shopNotFound(): ApiError<'SHOP_NOT_FOUND'> {
  return new ApiError(404, 'SHOP_NOT_FOUND', '매장을 찾을 수 없습니다.');
}

export function unauthorized(): ApiError<'UNAUTHENTICATED'> {
  return new ApiError(401, 'UNAUTHENTICATED', '다시 로그인해 주세요.');
}

// 옛 주소(/api/shops/{shopId}/…)에서 세션 주소로 옮긴 리소스의 가드. 매장은 세션(웹 쿠키·앱 Bearer)으로 정한다(ADR-0009).
// 멱등 지문은 옛 주소 모양으로 계산한다 — 저장된 키는 만료되지 않아, 전환 전에 옛 주소로 저장한 쓰기도 계속 재생해야 한다.
@Injectable()
export class ShopSessionGuard extends OwnerSessionGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    await super.canActivate(context);
    const request = context.switchToHttp().getRequest<ShopSessionRequest>();
    request.ownerShopId = request.ownerSession.shopId;
    request.fingerprintAsLegacy = true;
    return true;
  }
}
