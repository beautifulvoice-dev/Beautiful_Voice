// S4 지갑 계약 타입 — wallet.openapi.yaml과 같은 모양. 매장은 로그인 세션으로 정한다(ADR-0009 A단계).
// 응답 타입은 모든 칸이 온다(값이 없으면 null). 잔액·잔여 횟수는 음수일 수 있다.

export type WalletUnitType = 'amount' | 'sessions';

export type WalletEntryLabel = 'payment' | 'deduct' | 'opening_balance' | 'refund' | 'deduct_cancel' | 'payment_cancel';

export interface PassSummary {
  id: string;
  name: string;
  menuId: string | null;
  /** 발급 당시 메뉴 이름 */
  menuName: string | null;
  remainingSessions: number;
  isPrimary: boolean;
  version: number;
}

/** GET /api/customers/{customerId}/wallet 의 data.wallet */
export interface CustomerWalletSummary {
  prepaidBalance: number;
  /** 보이는 횟수권만. 대표 먼저, 그다음 발급순 */
  passes: PassSummary[];
}

/** POST /api/passes 응답 */
export interface CustomerPass extends PassSummary {
  customerId: string;
}

/** POST /api/passes 본문. 구매 금액(원)은 지갑 거래가 아니다 */
export interface PassInput {
  customerId: string;
  name: string;
  menuId: string;
  sessions: number;
  isPrimary?: boolean;
}

/** POST /api/wallet-entries 본문. value는 양수, 부호는 서버가 label로 정한다 */
export interface WalletEntryInput {
  customerId: string;
  unitType: WalletUnitType;
  /** sessions면 필수 */
  passId?: string | null;
  label: 'payment' | 'deduct';
  value: number;
  memo?: string | null;
}

/** 지갑 거래 한 줄. 고객 아래 조회는 customerId를 뺀 CustomerWalletEntry로 준다 */
export interface WalletEntry {
  id: string;
  customerId: string;
  unitType: WalletUnitType;
  passId: string | null;
  label: WalletEntryLabel;
  signedDelta: number;
  /** 종료 5분 전 완료 카드 차감이면 그 예약 */
  appointmentId: string | null;
  cycleSeq: number | null;
  /** 차감취소(deduct_cancel)면 되돌린 원래 차감 거래 */
  reversesEntryId: string | null;
  /** 아직 취소하지도 값(금액·횟수·종류)을 고치지도 않은 완료 카드 차감이면 createdAt + 24시간(이 시각 전까지 취소 가능), 아니면 null */
  cancellableUntil: string | null;
  memo: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** POST /api/wallet-entries 응답 — 적용 직후 값. 해당 단위가 아니면 null */
export interface WalletEntryRecorded extends WalletEntry {
  prepaidBalance: number | null;
  remainingSessions: number | null;
}

/** POST /api/wallet-entries/{entryId}/cancellations 본문 — 원래 차감 거래의 version */
export interface DeductCancelInput {
  version: number;
}

export type DeductCancelWarningCode =
  | 'POST_VISIT_CANCELLED' | 'POST_VISIT_FOLLOW_UP_DISMISSED' | 'POST_VISIT_ALREADY_SENT' | 'POST_VISIT_SEND_UNCONFIRMED';
export interface DeductCancelWarning {
  code: DeductCancelWarningCode;
  relatedIds: string[];
}

/** 차감취소 응답(application/json). envelope이면 data = { walletEntry, warnings } */
export interface DeductCancelled extends WalletEntryRecorded {
  warnings: DeductCancelWarning[];
}

/** DEDUCT_EDITED(409) = 고친 차감은 취소할 수 없다(D-138). 지운 차감은 404 */
export type DeductCancelErrorCode =
  | 'DEDUCT_NOT_CANCELLABLE' | 'DEDUCT_ALREADY_CANCELLED' | 'DEDUCT_CANCEL_EXPIRED' | 'DEDUCT_EDITED' | 'VERSION_CONFLICT';

/**
 * GET /api/customers/{customerId}/wallet 의 data — 하나라서 wallet으로 감싼다(api-rules R4).
 * 1단계 호환으로 옛 모양(data에 바로 prepaidBalance·passes)도 함께 준다. 2단계에서 wallet만 남긴다.
 */
export interface CustomerWalletRead extends CustomerWalletSummary {
  wallet: CustomerWalletSummary;
}
export type CustomerWalletEntry = Omit<WalletEntry, 'customerId'>;
export interface WalletReadResponse<T> {
  success: true;
  data: T;
  error: null;
}
export interface CustomerWalletEntries {
  walletEntries: CustomerWalletEntry[];
  nextCursor: string | null;
}

/**
 * PATCH /api/customers/{customerId}/wallet/entries/{entryId} 본문(D-138). 고치기는 보낸 칸만 바꾸고, 지움은 다른 칸과 함께 못 보낸다.
 * value는 양수 크기(부호는 거래 종류가 정한다), label은 같은 부호끼리만(payment↔refund, deduct↔payment_cancel).
 */
export type WalletEntryPatch =
  | { version: number; value?: number; label?: 'payment' | 'refund' | 'deduct' | 'payment_cancel'; memo?: string | null }
  | { version: number; voided: true };

/** 위 PATCH 응답의 data. balanceAfter = 적용 직후 그 항목의 선불 잔액 또는 잔여 횟수 */
export interface WalletEntryPatched {
  walletEntry: CustomerWalletEntry;
  balanceAfter: number;
  warnings: DeductCancelWarning[];
}

/**
 * PATCH /api/customers/{customerId}/wallet/passes/{passId} 본문 — 한 번에 하나만.
 * 대표로 고르기 {version, isPrimary: true}(같은 고객의 지금 대표는 같은 저장에서 내린다),
 * 지우기 {version, active: false}(행은 숨김으로 남는다. 지움 표시하지 않은 거래가 있으면 409 PASS_IN_USE).
 */
export type CustomerPassPatch = { version: number; isPrimary: true } | { version: number; active: false };

/** 위 PATCH 응답의 data. 지운 횟수권은 isPrimary false로 온다. 다른 횟수권의 대표·version이 바뀌었을 수 있어 화면은 지갑 요약을 다시 읽는다 */
export interface CustomerPassPatched {
  pass: PassSummary;
}
