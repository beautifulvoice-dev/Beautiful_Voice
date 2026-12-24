// 홈의 예약·문의 카드(F01) 화면이 쓰는 모양 — 카드·목록은 S05 계약(@bv/contracts actions) 그대로, 요청·결과는 화면이 쓰는 칸만.
import type { BlankField, BookingAccepted, CancelSmsCard, BookingAcceptPreview, BookingAcceptPreviewRequest, BookingAcceptRequest as AcceptBody, BookingCard, BookingChanges, BookingChangeCard, BookingCancelCard, BookingChangeAccepted, BookingCancelAccepted, BookingChangePreview, BookingCancelPreview, CardChannel, CardCustomer, CardEvidence, ConfirmationSmsPlan, HomeCard as ContractHomeCard, NaverFollowUpCard, Page, PendingActionPage } from '@bv/contracts';
import type { DismissRequest } from '@bv/contracts';
import { formatPhone } from '@/features/customers/model';
import type { HttpError } from '@/lib/http';

export type { BookingCard, CardCustomer, CardEvidence, InquiryCard } from '@bv/contracts';

export type ChangeCancelCard = BookingChangeCard | BookingCancelCard;
export const isChangeCancel = (card: HomePage['items'][number]): card is ChangeCancelCard =>
  card.kind === 'booking_change' || card.kind === 'booking_cancel';

export type HomeCard = ContractHomeCard | CancelSmsCard | NaverFollowUpCard;

/**
 * 취소 문자 카드(D-143·D-144, M7-F13): 카드 수락으로 넣은 예약을 되돌렸는데 손님이 확정·사전 안내 문자를 이미 받았을 때 한 장.
 * 계약 actions.openapi.yaml CancelSmsCard. 만료 시각(expiresAt)은 되돌린 예약 시각 — 지나면 알림 없이 만료(D-144). smsText는 서버가 그린 글 그대로.
 */
export type { CancelSmsCard, NaverFollowUpCard } from '@bv/contracts';
/**
 * 쌓음(밤이면 scheduledFor에 다음 08:00), 또는 보내지 않음과 그 이유(원래 문자가 끝내 나가지 않음 original_not_sent,
 * 번호 없음·수신 거부·예약이 먼저 시작 등). 서버 수락 결과(RevertSmsAccepted.confirmationSms)를 어댑터가 바꾼다.
 */
export type CancelSmsResult = { outcome: 'queued'; scheduledFor: string | null } | { outcome: 'skipped'; reason: NonNullable<ConfirmationSmsPlan['reason']> };

/** 홈 목록 한 쪽: 완료·보완 카드에 예약·문의 카드가 같은 목록으로 섞여 온다(M5-R1). 순서는 서버가 정한다. */
export type HomePage = Page<PendingActionPage['items'][number]>;

/** 원장이 손댄 칸만 보낸다 — 서버가 카드 값과 비교해 "그대로 / 고쳐서 수락"을 가른다. acceptSurface('web')는 HTTP 어댑터가 붙인다. */
export type BookingAcceptRequest = Omit<AcceptBody, 'acceptSurface'>;

export type BookingAcceptResult = Pick<BookingAccepted, 'kind' | 'outcome' | 'appointmentId' | 'customerId' | 'startAt' | 'warnings' | 'confirmationSms'>;

/** 수락 전 미리 보기에서 화면이 쓰는 칸: 남은 빈 칸, 고친 값 기준 경고, 확정 문자를 보낼지. */
export type BookingPreview = Pick<BookingAcceptPreview, 'kind' | 'blanks' | 'warnings' | 'confirmationSms'>;

export type CardAcceptResult = BookingAcceptResult | BookingChangeAccepted | BookingCancelAccepted;
export type CardPreview = BookingPreview | BookingChangePreview | BookingCancelPreview;

export type DismissReason = NonNullable<DismissRequest['reason']>;

export interface CardsApi {
  /** 지금 고친 값으로 수락하면 어떻게 되는지 묻는다(S05 preview). 아무것도 저장하지 않는다. */
  preview(id: string, request: BookingAcceptPreviewRequest): Promise<CardPreview>;
  /** 카드의 근거가 된 연락 원문, 온 순서. 상세를 열 때만 읽는다(목록에는 없다). */
  evidence(id: string): Promise<CardEvidence[]>;
  /** 빈 메뉴 칸을 [수정]할 때 고를 매장 메뉴. */
  menus(): Promise<{ id: string; name: string }[]>;
  accept(id: string, request: BookingAcceptRequest, key: string): Promise<CardAcceptResult>;
  /** 문의 카드 [문자 앱 열기] = 답장하러 감 → 완료(정본 M5-R10, D-117). */
  complete(id: string, cardVersion: number, key: string): Promise<void>;
  /** 예약·문의 카드 [치우기] — 3초 실행 취소가 지난 뒤에만 보낸다(S3-R3). */
  dismiss(id: string, cardVersion: number, key: string, reason?: DismissReason): Promise<void>;
  /** 취소 문자 카드 [수락](POST /accept, 원장 승인 뒤에만 취소 문자 한 통, Tier 3). */
  resolveCancelSms(id: string, cardVersion: number, key: string): Promise<CancelSmsResult>;
  /** 네이버 후속 조치 카드 [네이버에서 확정했어요](POST /accept) — 보류한 확정 문자를 그때 다시 판정해 한 통(D-186). 결과 모양은 취소 문자와 같다. */
  confirmNaverFollowUp(id: string, cardVersion: number, key: string): Promise<CancelSmsResult>;
}

const BLANK_FIELDS: BlankField[] = ['customerName', 'customerPhone', 'menu'];
/** 고친 값을 넣고도 비어 있는 칸 — 수락하려면 칸마다 [비우기]로 확인받아야 한다(M5-R17, D-153). */
export const remainingBlanks = (card: BookingCard, changes: BookingChanges): BlankField[] => BLANK_FIELDS.filter((field) =>
  !(field === 'menu' ? changes.menuId ?? card.menu : field === 'customerName' ? changes.customerName ?? card.customer.name : changes.customerPhone ?? card.customer.phone));

export const isHomeCard = (item: HomePage['items'][number]): item is HomeCard =>
  item.kind === 'booking_registration' || item.kind === 'inquiry' || isChangeCancel(item) || item.kind === 'booking_revert_sms'
  // 네이버 후속 조치는 아는 이유만 그린다 — 모르는 reason은 목록에서 건너뛴다(계약 NaverFollowUpCard.reason, 장수만 알림).
  || (item.kind === 'follow_up' && item.reason in NAVER_FOLLOW_UP_LABEL);

/** 네이버 후속 조치 카드 이름(치우기 실행 취소 줄 등). ASSUMPTION: 정본에 없는 웹 초안 낱말. */
export const NAVER_FOLLOW_UP_LABEL: Record<NaverFollowUpCard['reason'], string> = {
  naver_time_mismatch: '네이버 시각 맞춤 카드',
  naver_apply_failed: '네이버 반영 실패 카드',
};

const CHANNEL_TEXT: Record<string, string> = { sms: '문자', call: '통화', naver: '네이버', naver_talktalk: '네이버 톡톡', kakao: '카카오톡' };
// ASSUMPTION: 원장 명령으로 생긴 카드(channel null)의 표시 낱말은 정본에 없어 모르는 값과 같은 "기타"로 둔다.
export const channelText = (channel: CardChannel) => (channel && CHANNEL_TEXT[channel]) ?? '기타';

/** 손님 표시: 이름이 없으면 번호. */
export const customerText = ({ name, phone }: Pick<CardCustomer, 'name'> & Partial<Pick<CardCustomer, 'phone'>>) => name ?? (phone ? formatPhone(phone) : '이름·번호 없음');

const sentAt = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit' });
// ASSUMPTION: 확정 문자 안내 문구는 정본에 "번호가 없어 문자를 못 보내요"(ST-M5-27)만 있다. 나머지는 웹 초안(PM 확인 전).
const SMS_SKIPPED: Partial<Record<NonNullable<ConfirmationSmsPlan['reason']>, string>> = {
  missing_phone: '번호가 없어 문자를 못 보내요.',
  invalid_phone: '문자를 받을 수 없는 번호라 확정 문자를 보내지 않아요.',
  landline: '문자를 받을 수 없는 번호라 확정 문자를 보내지 않아요.',
  opted_out: '문자 수신을 거부한 손님이라 확정 문자를 보내지 않아요.',
  missing_owner_phone: '매장 연락 번호가 없어 확정 문자를 보내지 못해요. 설정에서 채워 주세요.',
  naver_time_mismatch: '시각을 고쳐서 확정 문자는 네이버에서 시각을 맞춘 뒤 보내요.',
  // ASSUMPTION: 웹 초안 문구(D-179). 네이버에 확정할 수 없는 매장이라 원장이 직접 확정한 뒤 보낸다.
  naver_apply_failed: '네이버에 확정하지 못해 확정 문자는 네이버에서 직접 확정한 뒤 보내요.',
};

/** 확정 문자 한 줄(수락 전 미리 보기·수락 결과 공용) — 예약은 들어가도 문자가 안 나가면 이유를 알린다(ST-M5-16). 밤 수락은 08:00(ST-M5-23). */
export function confirmationSmsText({ willSend, reason, scheduledAt }: ConfirmationSmsPlan): string {
  if (!willSend) return (reason && SMS_SKIPPED[reason]) ?? '확정 문자는 보내지 않아요.';
  return scheduledAt ? `확정 문자는 ${sentAt.format(new Date(scheduledAt))}에 보내요.` : '확정 문자를 보내요.';
}

/** 곧 만료 표식(v2.6.2 AC-WEB-13, DEC-026): 만료까지 2시간이 안 남은 카드에만. 이미 지났거나 멀면 null. */
export const expiringText = (expiresAt: string, now = Date.now()) => {
  const left = Date.parse(expiresAt) - now;
  return left > 0 && left < 2 * 60 * 60 * 1000 ? `곧 사라져요 · ${sentAt.format(new Date(expiresAt))}까지` : null;
};

export function hasFieldError({ details }: HttpError, field: string): boolean {
  return Array.isArray(details.fields) && details.fields.some((item) => item?.field === field);
}

/** 수락 422(카드는 그대로) → 원장에게 보일 안내. VALIDATION_FAILED는 details.fields[{ field, code }](api-rules R5). */
export function acceptRejectText({ code, details }: HttpError): string {
  if (code === 'BLANKS_UNCONFIRMED') return '비어 있는 칸을 다시 확인해 주세요.';
  if (code === 'NAME_UNCONFIRMED') return '명단 이름과 폰 연락처 이름이 달라요. 사용할 이름을 골라 주세요.';
  const fields = Array.isArray(details.fields) ? (details.fields as { field?: unknown; code?: unknown }[]) : [];
  if (fields.some((f) => f?.code === 'CUSTOMER_LOCKED')) return '명단에 있는 손님의 이름·번호는 고객 화면에서 고쳐 주세요.';
  if (fields.some((f) => f?.field === 'startAt' && f.code === 'REQUIRED')) return '날짜·시각을 골라 주세요.';
  return '날짜·시각과 이름이나 번호를 확인해 주세요.';
}
