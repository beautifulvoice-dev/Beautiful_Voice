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
  | ErrorResponse<'VERSION_CONFLICT' | 'INVALID_TRANSITION' | 'COMPLETION_ALREADY_DEDUCTED'>;

// S10 완료 카드 후속 동작 (rev.3.1). 웹 [보류]와 앱 좌 슬라이드는 같은 dismiss → 3초 동안 undismiss 가능.
export interface CardVersionRequest {
  cardVersion: number;
}

export interface DismissRequest extends CardVersionRequest {
  mode: 'soft';
  /** 홈 카드(등록·문의·변경·취소)를 치운 이유(A7, #111-5). 완료 카드에는 보내지 않는다(422 NOT_ALLOWED). */
  reason?: 'already_handled' | 'wrong_content' | 'not_booking';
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
export interface ActionListData<T = ActionCard | HomeCard | DismissedCompletion> {
  actions: T[];
  nextCursor: string | null;
}

/** 모르는 code·reason이 와도 409 공통 처리(목록 다시 읽기). 카드 종류가 늘면 값이 늘어난다. */
export type CardActionConflict =
  | (ErrorResponse<'VERSION_CONFLICT'> & { details: { currentVersion?: number } })
  | ErrorResponse<'UNDO_EXPIRED'>
  /** S05 예약·문의 카드가 만료됐다(M5-R5). */
  | ErrorResponse<'CARD_EXPIRED'>
  /** S05 알림 수락(acceptSurface notification)인데 깨끗한 카드가 아니다(ST-M5-12·13). */
  | (ErrorResponse<'CARD_NOT_CLEAN'> & { details: { reasons: ('WARNINGS' | 'BLANKS' | 'TIME_CHECK' | 'CHANGES' | 'MENU_CHECK' | 'NAME_CHECK' | 'KIND')[] } })
  /**
   * A6 대상 예약이 카드가 본 판과 다르다 — 원장이 손으로 바꿨다(D-158, 메모만 고쳐도). 수락을 한 번 막고 지금 예약(details.target)을 보인다.
   * /accept는 카드의 대상을 지금 값으로 고치고 새 판(details.cardVersion)을 준다 — 그 판으로 다시 수락하면 통과. /preview는 카드를 고치지 않는다.
   */
  | (ErrorResponse<'TARGET_CHANGED'> & { details: { target?: CardTarget; cardVersion?: number } })
  /** A6 대상 예약이 이미 예정이 아니다(취소·되돌림 등). 치우기만 된다(D-158). */
  | ErrorResponse<'TARGET_CANCELLED'>
  /** S05 수락에서 채운 번호를 같은 매장의 다른 고객이 쓴다. 카드는 그대로. */
  | ErrorResponse<'PHONE_IN_USE'>
  | (ErrorResponse<'INVALID_TRANSITION'> & {
      details: { reason?: 'NOT_DISMISSED' | 'APPOINTMENT_NOT_SCHEDULED' | 'ACTIVE_CARD_EXISTS' | 'WRONG_KIND' };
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
  /** 네이버 자동 등록을 되돌렸으면 true — 캘린더에서만 무효이고 네이버 예약은 그대로다(DEC-213). 화면이 안내한다. */
  naverStillBooked: boolean;
}

export type UndoBlocked = ErrorResponse<'UNDO_BLOCKED'> & {
  /** NOT_REVERTIBLE 대상 아님 · EXPIRED 24시간 지남(PATCH status voided와 같은 판정) */
  details: { reason: 'TARGET_CHANGED' | 'SMS_CLAIMED' | 'ALREADY_UNDONE' | 'NOT_REVERTIBLE' | 'EXPIRED' };
};

/** GET /api/auto-applied — 수락 없이 들어간 네이버 예약·네이버에서 끝난 취소 반영(최근 7일, 반영 시각 내림차순, #297 나4). */
export interface AutoAppliedItem {
  /** POST /api/undo/{id}에 넣는 값. 취소 반영 줄은 되돌릴 수 없어 null(D-162). */
  undoId: string | null;
  appointmentId: string;
  appointmentVersion: number;
  kind: 'naver_confirmed' | 'naver_cancelled';
  /** 고객을 정했으면 고객 이름, 아니면 알림 속 이름. */
  customerName: string | null;
  customerLinked: boolean;
  startAt: string;
  /** 변경 반영 자리. 지금은 늘 null(변경은 카드로 묻는다). */
  previousStartAt: string | null;
  menuName: string | null;
  appliedAt: string;
  /** 이 시각 전까지 되돌릴 수 있다. 지났거나 예정 상태가 아니거나 취소 반영이면 null. */
  revertibleUntil: string | null;
  /** 누구인지 묻는 카드(customer_link)가 대기 중이면 그 카드 id. */
  customerLinkCardId: string | null;
}

export type AutoAppliedPage = Page<AutoAppliedItem>;

// ── S05 예약·문의 카드(M5-F1·F2·F5·F6·F11). 웹 가정(apps/web features/cards/api.ts)과 같은 모양 ──

/** 출처 목록(SOURCE_CHANNELS)의 일부. 원장 명령으로 생긴 카드는 null. */
export type CardChannel = 'sms' | 'call' | 'naver' | 'naver_talktalk' | 'kakao' | null;

/** 고객 후보(M5-R6). id가 null이면 처음 보는 손님 — 수락할 때 등록한다. */
export interface CardCustomer {
  id: string | null;
  name: string | null;
  /** 숫자만. null이면 확정 문자를 못 보낸다(M5-R7). */
  phone: string | null;
  /** 같은 번호의 숨긴 고객 — 수락하면 되살린다(ST-M5-26). */
  hidden: boolean;
}

/** crm BookingWarning과 같은 모양(카드에는 겹침·영업시간·휴무만). */
export interface BookingWarningItem {
  code: 'OVERLAP_APPOINTMENT' | 'OVERLAP_BLOCK' | 'OUTSIDE_BUSINESS_HOURS' | 'CLOSED_DAY';
  relatedIds: string[];
}

/** 카드의 근거가 된 연락 한 건(GET /api/actions/{id}/evidence). 상세를 열 때만 읽는다 — 목록·폰 알림에는 원문이 없다. */
export interface CardEvidence {
  id: string;
  channel: Exclude<CardChannel, null>;
  /** outbound = 원장이 보낸 글. */
  direction: 'inbound' | 'outbound';
  /** 연락이 실제로 온(보낸) 시각. */
  occurredAt: string;
  /** 문자 원문, 통화는 받아쓴 글. null이면 남은 원문이 없다 — 요약을 원문처럼 보이지 않는다. */
  text: string | null;
}
export interface CardEvidencePage { items: CardEvidence[] }

interface CardBase {
  id: string;
  status: 'pending';
  cardVersion: number;
  channel: CardChannel;
  /** 마지막 연락을 받은 시각(표시용, 정렬 키 아님). */
  receivedAt: string;
  /**
   * 예약 등록 카드는 제안 시각, 문의 카드는 48시간 뒤(M5-R5). timeCheck 카드는 두 후보 중 늦은 시각(D-157).
   * 취소 카드는 대상 예약 시각(D-144), 변경 카드는 대상·새 시각 중 이른 쪽(ASSUMPTION).
   */
  expiresAt: string;
  summary: string;
  customer: CardCustomer;
  /**
   * 이 카드에 붙은 뒤 연락에서 손님이 거절했다("손님이 거절함" 표시, #178). 카드는 닫히지 않고 원장이 치운다 —
   * 판정이 틀려 예약 요청이 조용히 사라지지 않게.
   */
  customerDeclined: boolean;
}

export interface BookingCard extends CardBase {
  kind: 'booking_registration';
  startAt: string | null;
  durationMin: number | null;
  menu: { id: string; name: string } | null;
  /** 규칙·모델 날짜가 다르다 — changes.startAt 없이는 수락할 수 없다. */
  timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
  warnings: BookingWarningItem[];
  /** 폰 알림에서 바로 [수락]을 보여 줘도 되는지(목록 시점 서버 판정). */
  quickAcceptable: boolean;
  /** "메뉴 확인"(D-155) — 포함·첫 낱말로 맞췄거나 못 맞춘 메뉴. 깨끗한 카드가 아니다. */
  menuCheck: boolean;
  /** 연락에 적힌 시술명 그대로(D-155). 시술명이 없으면 null. */
  menuText: string | null;
  /** "다녀간 예약"(AC-AGT-23) — 통화로 합의한 시각이 이미 지났다. 받은 뒤 48시간 만료, 수락하면 문자 없이 기록. */
  pastVisit: boolean;
  /**
   * "이름 확인"(#105, DEC-219) — 번호는 명단 고객과 같은데 폰 연락처 이름이 명단 이름과 다르다. 원장이 수락할 때 nameCheck로 한 번 고른다.
   * 깨끗한 카드가 아니다(CARD_NOT_CLEAN NAME_CHECK). 같은 고객의 같은 연락처 이름에 "그대로"를 고른 적이 있으면 null.
   */
  nameMismatch: { rosterName: string; contactName: string } | null;
}

export interface InquiryCard extends CardBase {
  kind: 'inquiry';
  askedStartAt: string | null;
  /** askedStartAt이 null이면 화면은 쓰지 않는다 — 답장을 고르지 않은 채로 시작한다. */
  suggestedReply: 'available' | 'other_time';
  /** 대표 번호에서 전해 온 문자("전달받은 문의"). 손님이 정해지지 않았다 — 답장·문자 앱 열기를 두지 않는다. */
  relayed: boolean;
}

/** A6 변경·취소할 예약. 목록을 읽을 때의 지금 예약 값(version도 지금 버전, 표시용). */
export interface CardTarget {
  appointmentId: string;
  version: number;
  startAt: string;
  durationMin: number;
  menu: { id: string; name: string } | null;
}

/** 대상이 하나면 target, 여럿이면 targetCandidates(시간순 최대 5, D-146). 둘 중 하나만 채운다. */
interface CardTargetChoice {
  target: CardTarget | null;
  targetCandidates: CardTarget[];
  /** 후보로 맞은 예약 수(target이면 1). 5보다 크면 "그 밖에 N건". */
  candidateTotal: number;
  /** target이 카드가 본 판과 다르거나 예정이 아니다 — 수락하면 409 TARGET_CHANGED(다시 수락 가능) 또는 TARGET_CANCELLED(치우기만), D-158. */
  targetChanged: boolean;
}

/** A6 예약 변경 카드(ST-M5-6). 늘 원장 승인, 알림 바로 수락 없음. customer.id는 늘 기존 고객(D-147). */
export interface BookingChangeCard extends CardBase, CardTargetChoice {
  kind: 'booking_change';
  /** 새 시각. null이면 시각은 그대로. */
  startAt: string | null;
  durationMin: number | null;
  menu: { id: string; name: string } | null;
  /** "메뉴 확인"(D-155) — 포함·첫 낱말로 맞췄거나 못 맞춘 메뉴. */
  menuCheck: boolean;
  /** 연락에 적힌 시술명 그대로(D-155). 시술명이 없으면 null. */
  menuText: string | null;
  timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
  warnings: BookingWarningItem[];
}

/** A6 예약 취소 카드(ST-M5-6). 늘 카드(D-49·D-50). customer.id는 늘 기존 고객(D-147). */
export interface BookingCancelCard extends CardBase, CardTargetChoice {
  kind: 'booking_cancel';
}

export type HomeCard = BookingCard | InquiryCard | BookingChangeCard | BookingCancelCard;

/**
 * 자동 등록된 네이버 예약의 손님이 누구인지 묻는 카드(A8 N-R6, #297 나5). 예약은 이미 캘린더에 있다.
 * 손님을 정하거나(어느 길로든) 예약이 예정 상태가 아니게 되면 목록에서 빠진다. 만료 = 예약 시각 + 24시간(DEC-208).
 */
export interface CustomerLinkCard {
  id: string;
  kind: 'customer_link';
  status: 'pending';
  cardVersion: number;
  summary: string;
  receivedAt: string;
  appointmentId: string;
  /** 알림 속 이름. */
  guestName: string;
  startAt: string;
  /** 같은 이름의 고객 후보(최대 5, 숨긴 고객 빼고). 없으면 빈 배열 → "새 고객으로 등록" 또는 "나중에". */
  candidates: { id: string; name: string; phoneTail: string | null }[];
  expiresAt: string;
}

/**
 * 되돌리기 취소 문자 카드(D-143·D-144, M7-R15). 확정·변경·사전 안내 문자가 이미 나간 예약을 24시간 안에 되돌렸을 때 한 장.
 * [수락](POST /accept)하면 smsText 그대로 한 통 나간다. 원래 예약 시각(expiresAt)이 지나면 알림 없이 빠진다.
 */
export interface CancelSmsCard {
  id: string;
  kind: 'booking_revert_sms';
  status: 'pending';
  cardVersion: number;
  expiresAt: string;
  customer: { name: string };
  /** 되돌린 예약. */
  appointment: { id: string; startAt: string };
  /** 서버가 그린 취소 문자(꼬리말 포함). */
  smsText: string;
}

/**
 * 네이버 후속 조치 카드(D-186). 원장이 네이버 요청 시각을 고쳐 수락해 확정 문자를 보류했다.
 * [네이버에서 확정했어요] = POST /accept(그때 다시 판정해 한 통), [치우기] = POST /dismiss(보류 문자 버림). 만료 없음.
 */
export interface NaverFollowUpCard {
  id: string;
  kind: 'follow_up';
  /** naver_time_mismatch = 시각을 맞춰 주세요(D-186), naver_apply_failed = 네이버 반영 실패(D-178·D-179). */
  reason: 'naver_time_mismatch' | 'naver_apply_failed';
  status: 'pending';
  cardVersion: number;
  summary: string;
  receivedAt: string;
  customer: { name: string };
  /** CRM에 저장한 예약(지금 시각). */
  appointment: { id: string; startAt: string };
  /** 손님이 네이버에서 요청한 시각. */
  requestedStartAt: string;
  /** false면 원장이 확정 문자를 끄고 수락했다 — [확정했어요]에도 보내지 않는다. */
  smsHeld: boolean;
}

/** POST /api/actions/{id}/link-customer — 손님 묻기 카드 답. */
export interface LinkCustomerRequest {
  cardVersion: number;
  choice: { kind: 'existing'; customerId: string } | { kind: 'create'; name: string; phone: string | null } | { kind: 'later' };
}

export interface LinkCustomerResult {
  outcome: 'linked' | 'later';
  /** 이은 고객. later면 null. */
  customerId: string | null;
  appointmentId: string;
  appointmentVersion: number;
}

/**
 * status=pending 대기 목록 전체: 완료 계열 카드 다음에 예약·문의 카드(S05). 순서는 서버가 정한다.
 * 웹이 가정 타입(features/cards/api.ts)을 이 계약으로 바꾸는 PR에서 CompletionActionPage를 이것으로 합친다.
 */
export type PendingActionPage = Page<ActionCard | HomeCard | CustomerLinkCard | CancelSmsCard | NaverFollowUpCard>;


export type BlankField = 'customerName' | 'customerPhone' | 'menu';

/** 원장이 손댄 칸만. 보내지 않은 칸은 카드 값 그대로. */
export interface BookingChanges {
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  startAt?: string;
  durationMin?: number;
  menuId?: string;
  memo?: string;
  /** false면 확정 문자를 보내지 않는다(기본 true). 이것만 바꾼 수락은 as_is. */
  sendConfirmation?: boolean;
}

export interface BookingAcceptPreviewRequest {
  cardVersion: number;
  changes: BookingChanges;
  /** A6 변경·취소 카드에서 targetCandidates 중 고른 예약(D-146). 후보가 있는 카드만. */
  targetAppointmentId?: string;
}

/** action_logs.accept_surface(#217)와 같은 값. */
export type AcceptSurface = 'web' | 'app' | 'notification';

export interface BookingAcceptRequest extends BookingAcceptPreviewRequest {
  /** 어디서 눌렀는지. notification이면 서버가 깨끗한 카드인지 다시 판정한다(메뉴가 빈 카드면 menuId 하나는 허용). */
  acceptSurface: AcceptSurface;
  /** 원장이 "비우기"로 확인한 빈 칸. 남은 빈 칸이 모두 있어야 한다(M5-R17). */
  clearedBlanks?: BlankField[];
  /**
   * 카드에 nameMismatch가 있으면 필수(없으면 422 NAME_UNCONFIRMED). keep = 명단 이름 그대로(다시 묻지 않음),
   * rename = 고객 이름을 name으로 고침(고객 화면 이름 고치기와 같은 검사·기록, AC-AGT-17). 이름 확인이 없는 카드에 보내면 422 NOT_ALLOWED.
   */
  nameCheck?: { choice: 'keep' } | { choice: 'rename'; name: string };
}

export interface ConfirmationSmsPlan {
  willSend: boolean;
  reason: 'missing_phone' | 'invalid_phone' | 'landline' | 'opted_out' | 'missing_owner_phone' | 'turned_off'
    /** 같은 예약의 사전 안내가 30분 안에 나감 / 보낼 때(밤이면 08:00)에 이미 예약이 시작함(M7-R4, D-115). */
    | 'pre_visit_soon' | 'starts_before_send'
    /** 이름·매장 이름에 문자로 보낼 수 없는 글자(이모지 등)가 있음. */
    | 'unsendable_text'
    /** 취소 문자 카드: 나간 줄 알았던 원래 문자가 모두 실패로 끝남. */
    | 'original_not_sent'
    /** 네이버 요청 시각을 고쳐 수락했거나(D-186) 네이버에 확정할 수 없는 매장이라(D-179) 보류함 — 후속 조치 카드 [네이버에서 확정했어요] 때 보낸다. */
    | 'naver_time_mismatch' | 'naver_apply_failed' | null;
  /** 바로 보내지 않을 때 그 시각: 밤이라 08:00로 미뤘거나, AI가 만든 예약이라 10분 늦췄을 때(ST-M5-23, D-35). null이면 수락 직후 보낸다. */
  scheduledAt: string | null;
}

export interface AcceptResult {
  result: 'as_is' | 'edited';
  editedFields: ('customer' | 'date' | 'time' | 'duration' | 'menu')[];
}

export interface BookingAcceptPreview extends AcceptResult {
  kind: 'booking_registration';
  cardVersion: number;
  customer: { id: string | null; name: string | null; phone: string | null; action: 'existing' | 'create' | 'revive' };
  startAt: string | null;
  durationMin: number;
  menu: { id: string; name: string } | null;
  blanks: BlankField[];
  warnings: BookingWarningItem[];
  confirmationSms: ConfirmationSmsPlan;
}

export interface BookingAccepted extends AcceptResult {
  kind: 'booking_registration';
  outcome: 'accepted';
  appointmentId: string;
  /** 수락 직후 [되돌리기](PATCH status voided)에 보낼 예약 버전. */
  appointmentVersion: number;
  customerId: string;
  startAt: string;
  warnings: BookingWarningItem[];
  confirmationSms: ConfirmationSmsPlan;
}

export interface BookingChangePreview extends AcceptResult {
  kind: 'booking_change';
  cardVersion: number;
  target: CardTarget;
  startAt: string;
  durationMin: number;
  menu: { id: string; name: string } | null;
  warnings: BookingWarningItem[];
  confirmationSms: ConfirmationSmsPlan;
}

export interface BookingCancelPreview extends AcceptResult {
  kind: 'booking_cancel';
  cardVersion: number;
  target: CardTarget;
  confirmationSms: ConfirmationSmsPlan;
}

export interface BookingChangeAccepted extends AcceptResult {
  kind: 'booking_change';
  outcome: 'accepted';
  appointmentId: string;
  /** 바뀐 뒤 예약 버전. 24시간 되돌리기 대상은 아니다(ASSUMPTION). */
  appointmentVersion: number;
  previousStartAt: string;
  startAt: string;
  warnings: BookingWarningItem[];
  confirmationSms: ConfirmationSmsPlan;
}

export interface BookingCancelAccepted extends AcceptResult {
  kind: 'booking_cancel';
  outcome: 'accepted';
  appointmentId: string;
  appointmentVersion: number;
  confirmationSms: ConfirmationSmsPlan;
}

/** 취소 문자 카드 수락. 못 보내도 수락(카드 닫힘)이고 이유는 confirmationSms.reason. */
export interface RevertSmsAccepted {
  kind: 'booking_revert_sms';
  outcome: 'accepted';
  confirmationSms: ConfirmationSmsPlan;
}

/** 네이버 후속 조치 카드 [네이버에서 확정했어요]. 못 보내도 수락(카드 닫힘)이고 이유는 confirmationSms.reason. */
export interface NaverFollowUpAccepted {
  kind: 'follow_up';
  outcome: 'accepted';
  confirmationSms: ConfirmationSmsPlan;
}

/** /accept 200 — 카드 종류(kind)로 나뉜다. */
export type BookingCardAccepted = BookingAccepted | BookingChangeAccepted | BookingCancelAccepted | RevertSmsAccepted | NaverFollowUpAccepted;

export interface InquiryReplied {
  status: 'resolved';
}

/** 422 NAME_UNCONFIRMED: 이름 확인 카드인데 nameCheck가 없다(#105). */
export type NameUnconfirmed = ErrorResponse<'NAME_UNCONFIRMED'> & { details: { rosterName: string; contactName: string } };

/** 422 BLANKS_UNCONFIRMED: 확인하지 않은 빈 칸. */
export type BlanksUnconfirmed = ErrorResponse<'BLANKS_UNCONFIRMED'> & { details: { fields: BlankField[] } };

/** 422 VALIDATION_FAILED(수락 본문). 공통 R5 모양 details.fields. */
export type AcceptValidationFailed = ErrorResponse<'VALIDATION_FAILED'> & {
  details: { fields: { field: string; code: 'REQUIRED' | 'NOT_BLANK' | 'BOTH_FILLED_AND_CLEARED' | 'CUSTOMER_LOCKED' | 'NOT_ALLOWED' | 'INVALID' }[] };
};

