// 앱 수집 올리기 API 타입(app-uplink.openapi.yaml, #297 가4·가5). 매장은 앱 Bearer 토큰이 정한다(ADR-0009).
// 앱(안드로이드 v2.6.2)이 이미 이 모양으로 보낸다 — 기본 응답은 맨몸 JSON, 공통 응답은 Accept로 고른다(api-rules R4 전환 경로).

export type AppTextChannel = 'sms' | 'kakao' | 'naver';
export type AppTextTransport = 'sms' | 'mms' | 'rcs';
export type AppTextCapturePath = 'notification' | 'sms_inbox' | 'rcs_store' | 'share';
export type AppContactDirection = 'inbound' | 'outbound';

export interface AppTextContact {
  /** 폰이 만든 고유 키, 1~128자. 같은 매장에서 같은 값이 다시 오면 재전송이다. */
  clientContactId: string;
  channel: AppTextChannel;
  /** channel이 sms일 때만 값이 있다. 채팅+는 rcs. */
  transport: AppTextTransport | null;
  direction: AppContactDirection;
  capturePath: AppTextCapturePath;
  occurredAt: string;
  /** 숫자만 8~12자리. 없으면 null. */
  counterpartPhone: string | null;
  /** 폰에 보인 상대 이름, 1~80자. 서버는 이것만으로 고객을 잇지 않는다. */
  senderLabel: string | null;
  /** 본문, 20,000자까지. */
  text: string;
  isSavedContact: boolean;
}

export interface AppContactsRequest {
  /** 1~50건. */
  contacts: AppTextContact[];
}

/**
 * accepted: 새로 받음 · duplicate: 이미 받음(같은 키, 또는 다른 길로 180초 안에 온 같은 글)
 * erased: 말소된 연락의 재전송이라 받지 않음 · rejected: 이 건의 값이 규칙을 어김(rejectCode)
 */
export type AppUploadResult = 'accepted' | 'duplicate' | 'erased' | 'rejected';
export type AppUploadRejectCode = 'TEXT_TOO_LONG' | 'PHONE_FORMAT' | 'OCCURRED_AT_RANGE' | 'TRANSPORT_CHANNEL_MISMATCH' | 'LABEL_TOO_LONG';

export interface AppContactResult {
  clientContactId: string;
  result: AppUploadResult;
  /** 받은 연락 id. 말소·거절이면 null. */
  contactId: string | null;
  rejectCode?: AppUploadRejectCode;
}

/** 보낸 순서 그대로 한 건에 한 줄. 공통 응답(Accept)이면 data: { contacts: AppContactResult[] }. */
export interface AppContactsResponse {
  results: AppContactResult[];
}

export interface AppCall {
  clientContactId: string;
  direction: AppContactDirection;
  outcome: 'answered' | 'missed' | 'rejected';
  /** 울린 시각. */
  occurredAt: string;
  /** 통화 길이(밀리초). missed·rejected면 서버가 0으로 저장한다. */
  durationMs: number;
  counterpartPhone: string | null;
  senderLabel: string | null;
  isSavedContact: boolean;
}

/** 공통 응답(Accept)이면 data: { call: AppCallResponse }. */
export interface AppCallResponse {
  result: AppUploadResult;
  contactId: string | null;
  rejectCode?: AppUploadRejectCode;
}

// ── 생존 신호·수집 진단·정책(#297 가7·가8·가9) ──
// 진단 칸은 운영자가 모든 매장 것을 읽는다. 숫자·참거짓·시각·영문 코드만 — 한글 문구·이름·번호·본문은 넣지 않는다.

export type AppEdition = 'full' | 'play' | 'mini';

/** POST /api/app/heartbeat — 15분마다, 권한·설정이 바뀐 때. */
export interface AppHeartbeat {
  appVersion: string;
  versionCode: number;
  edition: AppEdition;
  osRelease: string | null;
  permissions: {
    notificationListener: boolean; smsRead: boolean; contacts: boolean; phoneState: boolean;
    callScreeningRole: boolean; batteryOptimizationExempt: boolean; overlay: boolean;
  };
  capture: {
    notificationEnabled: boolean; kakaoEnabled: boolean; recordingUploadEnabled: boolean;
    lastNotificationAt: string | null; lastCallSyncAt: string | null; outboxBacklog: number;
  };
  smsInbox: { lastSweepAt: string | null; inbound24h: number; outbound24h: number; lastErrorCode: string | null };
  rcs: {
    storeState: 'unknown' | 'readable' | 'locked' | 'absent';
    fallbackState: 'none' | 'guide_shown' | 'sms_pending' | 'sms_confirmed' | 'unverified';
    readEnabled: boolean; lastReadAt: string | null; inbound24h: number; outbound24h: number; lastErrorCode: string | null;
  };
}

/** 공통 응답(Accept)이면 data: { heartbeat: AppHeartbeatResponse }. */
export interface AppHeartbeatResponse {
  pendingCardCount: number;
  advice: ('show_chat_plus_off_guide' | 'update_available' | 'relogin_required')[];
}

/** POST /api/app/diagnostics — 앞서 성공한 전송 이후의 증분. 그날(매장 날짜) 분류·사유마다 더한다. 같은 키 재전송은 다시 더하지 않는다. 성공은 204. */
export interface AppDiagnostics {
  day: string;
  counts: { category: string; reasonCode: string; seen: number; dropped: number; sent: number }[];
}

/** GET /api/app/policy. 공통 응답(Accept)이면 data: { policy: AppPolicy }. */
export interface AppPolicy {
  minSupportedVersion: string;
  latest: { version: string; versionCode: number; sha256: string; downloadUrl: string } | null;
  rcsStoreReadEnabled: boolean;
  overlayShadowEnabled: boolean;
}

// ── 통화 녹음(#297 가6) ──

/** POST /api/app/calls/recordings의 multipart `meta` 칸(JSON). `audio` 칸은 파일(50MB까지). */
export interface AppRecordingMeta {
  /** 같은 통화의 clientContactId. 통화를 먼저 올려야 한다(없으면 404 CALL_NOT_FOUND). */
  clientContactId: string;
  /** audio 파일의 sha256(소문자 16진수 64자). 서버가 다시 계산해 다르면 422 FILE_HASH_MISMATCH. */
  fileSha256: string;
  /** audio/로 시작하는 형식. */
  mimeType: string;
  durationMs: number;
}

/** 새로 붙이면 201 accepted, 이미 녹음이 있으면 200 duplicate, 말소된 통화면 200 erased. 공통 응답이면 data: { recording }. */
export interface AppRecordingResponse {
  result: 'accepted' | 'duplicate' | 'erased';
  contactId: string | null;
}
