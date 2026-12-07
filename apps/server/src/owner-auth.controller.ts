import type { OwnerSessionResponse, OwnerShopResponse } from '@bv/contracts';
import {
  Body, Controller, Get, Header, HttpCode, Param, Post, Query, Redirect, Req, Res, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from './common/api-error';
import { JsonRepresentation } from './common/json-representation';
import {
  OwnerSessionGuard, requireOwnerIdentity, requireOwnerShop, shopNotFound, type OwnerSessionRequest,
} from './common/owner-shop.guard';
import { DatabaseService } from './database.service';
import { authenticateKakaoOwner, KakaoLoginError, kakaoAuthorizationUrl } from './kakao-login';
import {
  authConfig, CALLBACK_PATH, makeCookie, ownerConsent, readCookie, SESSION_COOKIE,
  SESSION_SECONDS, signCookie, STATE_COOKIE, STATE_SECONDS, verifyCookie,
} from './owner-session';

@Controller('api')
export class OwnerAuthController {
  constructor(private readonly database: DatabaseService) {}

  @Get('auth/kakao/start')
  @Redirect()
  @Header('Cache-Control', 'no-store')
  start(@Res({ passthrough: true }) response: ServerResponse): { url: string } {
    const config = requireConfig();
    ownerConsent();
    const state = randomBytes(32).toString('base64url');
    const cookie = signCookie(config.key, 'oauth-state', state, STATE_SECONDS);
    response.setHeader('Set-Cookie', makeCookie(STATE_COOKIE, cookie, STATE_SECONDS, CALLBACK_PATH, config.secure));
    return { url: kakaoAuthorizationUrl(config, state).href };
  }

  @Get('auth/kakao/callback')
  @Redirect('/')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async callback(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Query('code') code: unknown,
    @Query('state') state: unknown,
  ): Promise<void> {
    const config = requireConfig();
    const clearState = makeCookie(STATE_COOKIE, '', 0, CALLBACK_PATH, config.secure);
    response.setHeader('Set-Cookie', clearState);
    const stateCookie = readCookie(request.headers.cookie, STATE_COOKIE);
    const expected = verifyCookie(config.key, 'oauth-state', stateCookie);
    if (!expected || typeof code !== 'string' || typeof state !== 'string') throw unauthorized();
    ownerConsent();
    const owner = await authenticateKakaoOwner(config, { code, state }, expected, this.database).catch((error: unknown) => {
      if (!(error instanceof KakaoLoginError)) throw error;
      if (error.reason === 'unavailable') {
        throw new ApiError(503, 'KAKAO_UNAVAILABLE', '카카오 로그인에 연결할 수 없습니다.');
      }
      throw unauthorized();
    });
    if (!owner) throw new ApiError(403, 'OWNER_NOT_REGISTERED', '등록된 원장 계정이 아닙니다.');
    const session = signCookie(config.key, 'owner-session', owner.userId + ':' + owner.shopId, SESSION_SECONDS);
    response.setHeader('Set-Cookie', [clearState, makeCookie(SESSION_COOKIE, session, SESSION_SECONDS, '/api', config.secure)]);
  }

  @Get('auth/session')
  @Header('Cache-Control', 'no-store')
  async session(@Req() request: IncomingMessage): Promise<OwnerSessionResponse> {
    const { userId, shopId } = await requireOwnerIdentity(this.database, request);
    const consent = ownerConsent();
    if (consent && !await this.database.ownerConsentAccepted(userId, consent.version)) return { shopId, consent };
    return { shopId };
  }

  @Post('auth/consent')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async acceptConsent(@Req() request: IncomingMessage, @Body('version') version: unknown): Promise<void> {
    const origin = new URL(requireConfig().redirectUri).origin;
    if (request.headers.origin !== origin) throw new ApiError(403, 'INVALID_ORIGIN', '허용되지 않은 요청입니다.');
    const { userId } = await requireOwnerIdentity(this.database, request);
    const consent = ownerConsent();
    if (!consent || consent.version !== version) {
      throw new ApiError(409, 'OWNER_CONSENT_CHANGED', '동의 내용이 바뀌었습니다. 다시 확인해 주세요.');
    }
    await this.database.recordOwnerConsent(userId, consent);
  }

  // 세션 주소: 매장은 세션(웹 쿠키·앱 Bearer)으로 정한다(ADR-0009).
  @Get('shop')
  @UseGuards(OwnerSessionGuard)
  @JsonRepresentation((shop: OwnerShopResponse) => ({ shop }))
  @Header('Cache-Control', 'no-store')
  currentShop(@Req() request: OwnerSessionRequest): Promise<OwnerShopResponse> {
    return this.readShop(request.ownerSession.shopId);
  }

  @Get('shops/:shopId')
  @Header('Cache-Control', 'no-store')
  async shop(@Req() request: IncomingMessage, @Param('shopId') requested: string): Promise<OwnerShopResponse> {
    const shopId = await this.requireShop(request);
    if (shopId !== requested) throw shopNotFound();
    return this.readShop(shopId);
  }

  private async readShop(shopId: string): Promise<OwnerShopResponse> {
    const shop = await this.database.withShop(shopId, async (client) => {
      const { rows: [row] } = await client.query<OwnerShopResponse>('SELECT id, name FROM crm.shop WHERE id = $1', [shopId]);
      return row;
    });
    if (!shop) throw shopNotFound();
    return shop;
  }

  private requireShop(request: IncomingMessage): Promise<string> {
    return requireOwnerShop(this.database, request);
  }
}

function requireConfig() {
  const config = authConfig();
  if (!config) throw new ApiError(503, 'AUTH_UNAVAILABLE', '로그인을 사용할 수 없습니다.');
  return config;
}

function unauthorized(): ApiError<'UNAUTHENTICATED'> {
  return new ApiError(401, 'UNAUTHENTICATED', '다시 로그인해 주세요.');
}
