import type { OwnerLogoutResponse, OwnerSessionResponse, OwnerShopResponse } from '@bv/contracts';
import {
  Body, Controller, Get, Header, HttpCode, Post, Query, Redirect, Req, Res, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from './common/api-error';
import { JsonRepresentation } from './common/json-representation';
import {
  OwnerSessionGuard, requireOwnerRequest, shopNotFound, unauthorized, type OwnerSessionRequest,
} from './common/owner-shop.guard';
import { DatabaseService } from './database.service';
import { KakaoLoginError, kakaoAuthorizationUrl, verifyKakaoCallback } from './kakao-login';
import { isInviteToken } from './provisioning/open-shop';
import {
  authConfig, CALLBACK_PATH, isSessionToken, makeCookie, ownerConsent, readCookie, SESSION_COOKIE,
  SESSION_SECONDS, signCookie, STATE_COOKIE, STATE_SECONDS, verifyCookie,
} from './owner-session';

@Controller('api')
export class OwnerAuthController {
  constructor(private readonly database: DatabaseService) {}

  @Get('auth/kakao/start')
  @Redirect()
  @Header('Cache-Control', 'no-store')
  // 초대 링크(?invite=)는 주소에 코드가 있다. 카카오로 넘어갈 때 Referer로 새지 않게 한다.
  @Header('Referrer-Policy', 'no-referrer')
  start(@Res({ passthrough: true }) response: ServerResponse, @Query('invite') invite?: unknown): Promise<{ url: string }> {
    return orLoginError(() => this.startLogin(response, invite));
  }

  private startLogin(response: ServerResponse, invite: unknown): { url: string } {
    const config = requireConfig();
    ownerConsent();
    if (invite !== undefined && !isInviteToken(invite)) throw inviteInvalid();
    const state = randomBytes(32).toString('base64url');
    // A1-2 초대 코드는 카카오로 보내지 않고, 이 브라우저의 서명된 state 쿠키(콜백 경로 전용, HttpOnly)에만 둔다.
    const cookie = signCookie(config.key, 'oauth-state', invite === undefined ? state : `${state}:${invite}`, STATE_SECONDS);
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
  ): Promise<{ url: string } | void> {
    return orLoginError(() => this.finishLogin(request, response, code, state));
  }

  private async finishLogin(request: IncomingMessage, response: ServerResponse, code: unknown, state: unknown): Promise<void> {
    const config = requireConfig();
    const clearState = makeCookie(STATE_COOKIE, '', 0, CALLBACK_PATH, config.secure);
    response.setHeader('Set-Cookie', clearState);
    const stateCookie = readCookie(request.headers.cookie, STATE_COOKIE);
    const [expected, invite] = (verifyCookie(config.key, 'oauth-state', stateCookie) ?? '').split(':');
    if (!expected || typeof code !== 'string' || typeof state !== 'string') throw unauthorized();
    ownerConsent();
    const kakaoId = await verifyKakaoCallback(config, { code, state }, expected).catch((error: unknown) => {
      if (!(error instanceof KakaoLoginError)) throw error;
      if (error.reason === 'unavailable') {
        throw new ApiError(503, 'KAKAO_UNAVAILABLE', '카카오 로그인에 연결할 수 없습니다.');
      }
      throw unauthorized();
    });
    const owner = invite ? await this.redeemInvite(invite, kakaoId) : await this.database.findKakaoOwner(kakaoId);
    if (!owner) throw new ApiError(403, 'OWNER_NOT_REGISTERED', '등록된 원장 계정이 아닙니다.');
    // S03: 로그인마다 DB 세션 한 줄(M2-R8). 쿠키에는 랜덤 토큰만 두고 DB에는 해시만 남는다.
    // 같은 브라우저에서 다시 로그인하면 그 브라우저의 이전 세션을 끊는다(D-140). 다른 기기는 그대로다.
    const previous = readCookie(request.headers.cookie, SESSION_COOKIE);
    if (isSessionToken(previous)) {
      const session = await this.database.resolveOwnerSession(previous, 'web');
      if (session) await this.database.revokeOwnerSession(session.shopId, session.sessionId);
    }
    const { token } = await this.database.createOwnerSession(owner, 'web');
    response.setHeader('Set-Cookie', [clearState, makeCookie(SESSION_COOKIE, token, SESSION_SECONDS, '/api', config.secure)]);
  }

  // 공통 응답을 고르면 data.session으로 감싼다. 실패(401·503)도 같은 상태로 감싼다. 고르지 않으면 지금 모양 그대로다.
  @Get('auth/session')
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation((session: OwnerSessionResponse) => ({ session }))
  async session(@Req() request: IncomingMessage): Promise<OwnerSessionResponse> {
    // 앱 Bearer로도 동의 문구를 읽는다(D-131).
    const { userId, shopId } = await requireOwnerRequest(this.database, request);
    const consent = ownerConsent();
    if (consent && !await this.database.ownerConsentAccepted(userId, consent.version)) return { shopId, consent };
    return { shopId };
  }

  // 성공은 본문 없는 204 그대로다. 공통 응답을 고르면 실패(401·403·409·503)만 감싼다.
  @Post('auth/consent')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation()
  async acceptConsent(@Req() request: IncomingMessage, @Body('version') version: unknown): Promise<void> {
    // 앱 Bearer로도 동의를 남긴다(D-131). 쿠키는 브라우저가 저절로 싣기 때문에 웹만 Origin을 본다.
    const { userId, surface } = await requireOwnerRequest(this.database, request);
    if (surface === 'web') requireSameOrigin(request);
    const consent = ownerConsent();
    if (!consent || consent.version !== version) {
      throw new ApiError(409, 'OWNER_CONSENT_CHANGED', '동의 내용이 바뀌었습니다. 다시 확인해 주세요.');
    }
    await this.database.recordOwnerConsent(userId, consent);
  }

  /**
   * 로그아웃(ST-M2-34, D-140). 기본은 이 기기만 끊고, {scope:'all'}이면 그 매장의 웹·앱 세션을 모두 끊는다.
   * 파일럿 앱·웹의 본문({all|revokeAll:true})과 응답({ok, revoked, revokedAll})을 그대로 받는다(D-122).
   * 이미 끊긴 세션이면 쿠키만 지운다(cookie_only). 응답을 잃고 다시 보내면 cookie_only가 오는데 이것도 성공이다.
   * 결과(그 세션은 끊김)가 같아 멱등 키는 두지 않는다.
   */
  @Post('auth/logout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  // 공통 응답(API 규칙 R4): 무엇이 끊겼는지를 session 아래에 둔다. ok는 success와 같아 뺀다. Accept가 없으면 옛 모양(파일럿 앱 D-122).
  @JsonRepresentation(({ revoked, revokedAll }: OwnerLogoutResponse) => ({ session: { revoked, revokedAll } }))
  async logout(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Body() body: unknown,
  ): Promise<OwnerLogoutResponse> {
    const all = isLogoutAll(body);
    const web = request.headers.authorization === undefined;
    // 쿠키 요청은 세션을 찾기 전에 출처부터 본다. 다른 사이트의 form POST가 쿠키를 지우지 못하게 한다.
    if (web) requireSameOrigin(request);
    // 모든 기기 로그아웃은 웹 설정에서만(M2-R10). 잃어버린 폰으로 다른 기기를 끊지 못하게 한다.
    if (all && !web) throw new ApiError(403, 'FORBIDDEN', '모든 기기 로그아웃은 웹 설정에서 할 수 있어요.');
    const owner = await requireOwnerRequest(this.database, request).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    });
    if (web) {
      response.setHeader('Set-Cookie', makeCookie(SESSION_COOKIE, '', 0, '/api', authConfig()?.secure ?? true));
    }
    if (!owner || (!all && !owner.sessionId)) return { ok: true, revoked: 'cookie_only', revokedAll: false };
    if (all) {
      await this.database.revokeShopOwnerSessions(owner.shopId);
      return { ok: true, revoked: 'all', revokedAll: true };
    }
    await this.database.revokeOwnerSession(owner.shopId, owner.sessionId!);
    return { ok: true, revoked: 'current', revokedAll: false };
  }

  // 세션 주소: 매장은 세션(웹 쿠키·앱 Bearer)으로 정한다(ADR-0009).
  @Get('shop')
  @UseGuards(OwnerSessionGuard)
  @JsonRepresentation((shop: OwnerShopResponse) => ({ shop }))
  @Header('Cache-Control', 'no-store')
  async currentShop(@Req() request: OwnerSessionRequest): Promise<OwnerShopResponse> {
    const { shopId } = request.ownerSession;
    const shop = await this.database.withShop(shopId, async (client) => {
      const { rows: [row] } = await client.query<OwnerShopResponse>('SELECT id, name FROM crm.shop WHERE id = $1', [shopId]);
      return row;
    });
    if (!shop) throw shopNotFound();
    return shop;
  }

  /** A1-2 초대를 쓰고 원장을 돌려준다. 이미 같은 계정으로 묶인 초대면 그냥 로그인. */
  private async redeemInvite(invite: string, kakaoId: string): Promise<{ userId: string; shopId: string }> {
    const redeemed = await this.database.redeemOwnerInvite(invite, kakaoId);
    switch (redeemed.status) {
      case 'linked': return redeemed.owner;
      case 'expired': throw new ApiError(403, 'OWNER_INVITE_EXPIRED', '초대 링크 기한이 지났어요. 새 링크를 받아 주세요.');
      case 'kakao_in_use': throw new ApiError(409, 'OWNER_ALREADY_REGISTERED', '이 카카오 계정은 이미 다른 매장에 연결돼 있어요.');
      default: throw inviteInvalid();
    }
  }
}

function requireConfig() {
  const config = authConfig();
  if (!config) throw new ApiError(503, 'AUTH_UNAVAILABLE', '로그인을 사용할 수 없습니다.');
  return config;
}

/**
 * 카카오 시작·콜백은 브라우저가 직접 여는 주소라, 거절을 JSON으로 주면 원장 화면에 글자만 보인다(#191 리뷰).
 * ApiError면 로그인 화면으로 돌려보내고 코드만 싣는다 — 화면이 아는 코드만 문구로 바꾼다. 초대 코드·개인정보는 주소에 넣지 않는다.
 * 예상 못 한 오류(500)는 그대로 올린다.
 */
async function orLoginError<T extends { url: string } | void>(work: () => T | Promise<T>): Promise<T | { url: string }> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError) return { url: `/login?error=${encodeURIComponent(error.code)}` };
    throw error;
  }
}

export function requireSameOrigin(request: IncomingMessage): void {
  const origin = new URL(requireConfig().redirectUri).origin;
  if (request.headers.origin !== origin) throw new ApiError(403, 'INVALID_ORIGIN', '허용되지 않은 요청입니다.');
}

function isLogoutAll(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const { scope, all, revokeAll } = body as Record<string, unknown>;
  return scope === 'all' || all === true || revokeAll === true;
}

function inviteInvalid(): ApiError<'OWNER_INVITE_INVALID'> {
  return new ApiError(403, 'OWNER_INVITE_INVALID', '쓸 수 없는 초대 링크예요. 새 링크를 받아 주세요.');
}
