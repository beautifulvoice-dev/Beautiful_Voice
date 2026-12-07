import type { ErrorResponse, Page } from './index';

export type CompletionWalletOverride =
  | { instrument: 'pass'; passId: string; sessions: number }
  | { instrument: 'prepaid'; amount: number }
  | { instrument: 'skipped' };

export interface CompletionPreviewRequest {
  cardVersion: number;
  customerVersion: number;
  customerName?: string;
  customerPhone?: string | null;
  walletOverride?: CompletionWalletOverride;
}

export interface CompletionResolveRequest extends CompletionPreviewRequest {
  action: 'approve';
  completionStep: 'all';
  expectedDeduction?: CompletionExpectedDeduction;
}

export type CompletionExpectedDeduction =
  | { instrument: 'pass'; quantity: number; passId: string }
  | { instrument: 'prepaid'; quantity: number; passId?: never }
  | { instrument: 'skipped'; quantity: 0; passId?: never };

export interface CompletionDeduction {
  instrument: 'pass' | 'prepaid' | 'skipped';
  quantity: number;
  passId?: string;
}

export interface CompletionPlan extends CompletionDeduction {
  rank: 1 | 2 | 3;
  needsChoice?: true;
}

export interface CompletionActionWarning {
  code: string;
  projectedBalance?: number;
}

export interface CompletionAction {
  id: string;
  kind: 'completion_cycle';
  status: 'pending';
  appointmentId: string;
  customerId: string;
  cardVersion: number;
  customerVersion: number;
  priorityRank: number;
  appointmentStartAt: string;
  customerName: string;
  menuName: string | null;
  deduction: CompletionPlan;
  warnings: CompletionActionWarning[];
}

export type ConfirmedDeduction =
  | { kind: 'none' }
  | { kind: 'amount'; amount: number; walletBalance: number }
  | { kind: 'sessions'; sessions: number; remainingSessions: number; passName: string; walletBalance?: number };

export type FollowUpCategory =
  | 'missing_phone' | 'invalid_phone' | 'missing_template' | 'invalid_template' | 'phone_changed' | 'merge_customers';

/** 완료 카드 승인 뒤 서버가 만든 보완 카드 — [빈칸 채우기](sms_follow_up)·병합 선택(choice). */
export interface FollowUpAction {
  id: string;
  kind: 'sms_follow_up' | 'choice';
  category: FollowUpCategory;
  status: 'pending';
  appointmentId: string;
  customerId: string;
  sourceCardId: string;
  cardVersion: number;
  customerVersion: number;
  priorityRank: number;
  appointmentStartAt: string;
  customerName: string;
  customerPhone: string | null;
  menuName: string | null;
  confirmedDeduction?: ConfirmedDeduction;
  conflictingCustomer?: { id: string; name: string; phone: string | null; active: boolean };
  /** phone_changed([다시 보내기])에만 — 원장이 승인한 사후 문자 본문. 새 번호로 그대로 보낸다. */
  messagePreview?: string;
}

export type ActionCard = CompletionAction | FollowUpAction;

export type CompletionActionPage = Page<ActionCard>;

export interface FillInRequest {
  cardVersion: number;
  customerVersion: number;
  customerPhone?: string;
  action: 'submit_fill_in';
}

export interface FollowUpSettled {
  outcome: 'follow_up';
  cardStatus: 'resolved' | 'pending';
  cardVersion: number;
  message: { status: 'queued' | 'already_queued' | 'needs_input' | 'skipped'; reason?: string };
}

export interface CompletionPreview {
  renderedPreview: string;
  templateId: string | null;
  templateSlot: 'post_session' | 'post_amount' | 'post_general' | 'custom';
  byteLength: number;
  messageType: 'SMS' | 'LMS' | null;
  valid: boolean;
  missingVariables: string[];
  deduction?: CompletionPlan;
  warnings: CompletionActionWarning[];
  cardVersion: number;
  customerVersion: number;
}

export type CompletionResolveResult =
  | {
      outcome: 'resolved';
      cardStatus: 'resolved';
      cardVersion: number;
      appointmentStatus: 'completed';
      deduction: CompletionDeduction & { prepaidBalance: number | null; remainingSessions: number | null };
      message: {
        status: 'queued' | 'already_queued' | 'needs_input' | 'skipped';
        reason?: string;
        followUpCardId?: string;
      };
    }
  | { outcome: 'failed'; reason: 'TARGET_CHANGED'; cardStatus: 'failed'; cardVersion: number }
  | {
      outcome: 'needs_input';
      cardStatus: 'pending';
      cardVersion: number;
      choiceCard: { id: string; kind: 'choice'; category: 'merge_customers' };
    }
  | FollowUpSettled;

export type CompletionConflict =
  | (ErrorResponse<'COMPLETION_PREVIEW_REQUIRED'> & { details: { reason: 'INSTRUMENT_CHANGED' | 'AMOUNT_CHANGED' } })
  | ErrorResponse<'VERSION_CONFLICT' | 'INVALID_TRANSITION'>;

// S10 완료 카드 후속 동작 (rev.3.1). 웹 [보류]와 앱 좌 슬라이드는 같은 dismiss → 3초 동안 undismiss 가능.
export interface CardVersionRequest {
  cardVersion: number;
}

export interface DismissRequest extends CardVersionRequest {
  mode: 'soft';
}

export interface DismissingResult {
  status: 'dismissing';
  // 서버 시각 + 3초. 실행 취소 띠의 카운트다운 기준.
  undoUntil: string;
  cardVersion: number;
}

export interface UndismissResult {
  status: 'pending';
  cardVersion: number;
}

export interface DismissedCompletion
  extends Pick<CompletionAction, 'id' | 'kind' | 'appointmentId' | 'appointmentStartAt' | 'cardVersion' | 'customerName' | 'menuName'> {
  status: 'dismissed';
  dismissReason: 'user';
  dismissedAt: string;
}

export type DismissedCompletionPage = Page<DismissedCompletion>;

// 공통 표현(Accept: application/vnd.beautifulvoice.envelope+json)의 목록 data. 미리 보기·쓰기는 일반 JSON 본문 그대로가 data다.
export interface ActionListData<T = ActionCard | DismissedCompletion> {
  actions: T[];
  nextCursor: string | null;
}

export type CardActionConflict =
  | (ErrorResponse<'VERSION_CONFLICT'> & { details: { currentVersion?: number } })
  | ErrorResponse<'UNDO_EXPIRED'>
  | (ErrorResponse<'INVALID_TRANSITION'> & {
      details: { reason?: 'NOT_DISMISSED' | 'APPOINTMENT_NOT_SCHEDULED' | 'ACTIVE_CARD_EXISTS' };
    });

export interface ResolveBatchRequest {
  mode: 'all_ready';
  dateScope: 'today' | 'any';
}

export type BatchSkipReason =
  | 'IN_PROGRESS'
  | 'NEGATIVE_BALANCE'
  | 'MISSING_INFO'
  | 'INSTRUMENT_CHANGED'
  | 'AMOUNT_CHANGED'
  | 'NEEDS_CHOICE'
  | 'TARGET_CHANGED'
  | 'NOT_PENDING'
  | 'STOPPED_BY_LIMIT';

export interface BatchCard {
  cardId: string;
  customerName: string;
}

export interface ResolveBatchResult {
  batchId: string;
  // 승인 + 사후 문자 대기 등록. 발송 완료가 아니다.
  queued: BatchCard[];
  completedWithoutSms: BatchCard[];
  skippedCounts: Partial<Record<BatchSkipReason, number>>;
  // skippedCounts.INSTRUMENT_CHANGED와 같은 값(명세 필드명).
  excludedInstrumentChanged: number;
}

// Tier 1 되돌리기 — 계약만 동결. 서버 구현은 AI 자동 반영과 함께.
export interface UndoResult {
  undoId: string;
  outcome: 'undone';
}

export type UndoBlocked = ErrorResponse<'UNDO_BLOCKED'> & {
  details: { reason: 'TARGET_CHANGED' | 'SMS_CLAIMED' | 'ALREADY_UNDONE' };
};
