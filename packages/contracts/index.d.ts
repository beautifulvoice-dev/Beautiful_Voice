export interface HealthResponse {
  status: 'ok';
}

// 공통 API 규약 (F-05, 02-architecture §4 "공통 규약"). 모든 오류 응답 본문은 이 형태다.
export type CommonErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL_ERROR'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INVALID_CURSOR'
  | 'INVALID_LIMIT';

export interface ErrorResponse<Code extends string = CommonErrorCode> {
  code: Code;
  // 사람이 읽는 설명. 개인정보(이름·전화번호·전사문)를 넣지 않는다.
  message: string;
  // 기계가 읽는 부가 정보(예: 잘못된 필드 목록). 없으면 빈 객체.
  details: Record<string, unknown>;
}

export interface JsonSuccess<T> {
  success: true;
  data: T;
  error: null;
}

export interface JsonFailure<Code extends string = CommonErrorCode> {
  success: false;
  data: null;
  error: ErrorResponse<Code>;
}

// 목록 응답. nextCursor가 null이면 마지막 페이지다.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}


export interface OwnerSessionResponse {
  consent?: { version: string; text: string };
  shopId: string;
}

/** POST /api/auth/logout 본문. 파일럿 앱·웹의 all·revokeAll도 받는다(D-122). */
export interface OwnerLogoutRequest {
  scope?: 'current' | 'all';
  all?: boolean;
  revokeAll?: boolean;
}

export interface OwnerLogoutResponse {
  ok: true;
  revoked: 'current' | 'all' | 'cookie_only';
  revokedAll: boolean;
}

/** POST /api/auth/app-pairing-codes — 웹 원장이 만드는 앱 연결 코드(숫자 8자리, 10분, 한 번). */
export interface AppPairingCode {
  code: string;
  expiresAt: string;
}
export type AppPairingCodeResponse = JsonSuccess<{ appPairingCode: AppPairingCode }>;

/** GET /api/auth/app-devices — 지금 연결된 폰(앱 세션이 살아 있는 기기). 연결된 순서의 반대(최근 먼저). */
export interface AppDevice {
  id: string;
  appVersion: string;
  /** 지금 세션으로 연결한 때. 같은 폰을 다시 연결하면 새로 바뀐다. */
  connectedAt: string;
  /** 폰이 서버에 마지막으로 닿은 때(생존 신호 또는 요청). */
  lastSeenAt: string;
  /** 지금 연결로 올라온 문자·통화·알림 가운데 서버가 마지막으로 받은 때. 아직 없으면 null. */
  lastContactReceivedAt: string | null;
}
export type AppDeviceListResponse = JsonSuccess<{ appDevices: AppDevice[] }>;

/** POST /api/auth/app-sessions 본문. 로그인 전 요청이라 Bearer가 없다. */
export interface AppSessionRequest {
  code: string;
  /** 앱이 설치 때 만든 난수. 다시 깔면 새 값이다. */
  installId: string;
  edition: 'full' | 'play' | 'mini';
  appVersion: string;
  versionCode: number;
  osRelease?: string | null;
}

/** token은 앱만 갖는다. 쓸 때마다 마지막 사용 뒤 90일로 늘어난다(D-134·D-141). 매장 이름은 GET /api/shop. */
export interface AppSession {
  token: string;
  expiresAt: string;
  deviceId: string;
}
export type AppSessionResponse = JsonSuccess<{ appSession: AppSession }>;

export interface OwnerShopResponse {
  id: string;
  name: string;
}

export * from './crm';
export * from './actions';
export * from './wallet';
export * from './sms';
export * from './imports';
export * from './contact-imports';
export * from './ledger-import';
export * from './app-uplink';
