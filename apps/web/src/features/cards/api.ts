// 홈의 예약·문의 카드(F01) 화면이 쓰는 모양 — 카드·목록은 S05 계약(@bv/contracts actions) 그대로, 요청·결과는 화면이 쓰는 칸만.
import type { BookingAccepted, BookingAcceptRequest as AcceptBody, BookingCard, CardChannel, CardCustomer, InquiryCard, PendingActionPage } from '@bv/contracts';
import { formatPhone } from '@/features/customers/model';

export type { BookingCard, CardCustomer, InquiryCard } from '@bv/contracts';

/** 홈이 그리는 카드. 계약의 예약 변경·취소 카드(A6)는 아직 그리지 않는다 — 목록에서 건너뛴다(isHomeCard). */
export type HomeCard = BookingCard | InquiryCard;

/** 홈 목록 한 쪽: 완료·보완 카드에 예약·문의 카드가 같은 목록으로 섞여 온다(M5-R1). 순서는 서버가 정한다. */
export type HomePage = PendingActionPage;

/** 원장이 손댄 칸만 보낸다 — 서버가 카드 값과 비교해 "그대로 / 고쳐서 수락"을 가른다. acceptSurface('web')는 HTTP 어댑터가 붙인다. */
export type BookingAcceptRequest = Omit<AcceptBody, 'acceptSurface'>;

export type BookingAcceptResult = Pick<BookingAccepted, 'kind' | 'outcome' | 'appointmentId' | 'customerId' | 'startAt' | 'warnings'>;

export interface CardsApi {
  accept(id: string, request: BookingAcceptRequest, key: string): Promise<BookingAcceptResult>;
  /** 문의 카드 [문자 앱 열기] = 답장하러 감 → 완료(정본 M5-R10, D-117). */
  complete(id: string, cardVersion: number, key: string): Promise<void>;
  /** 예약·문의 카드 [치우기] — 3초 실행 취소가 지난 뒤에만 보낸다(S3-R3). */
  dismiss(id: string, cardVersion: number, key: string): Promise<void>;
}

export const isHomeCard = (item: HomePage['items'][number]): item is HomeCard =>
  item.kind === 'booking_registration' || item.kind === 'inquiry';

const CHANNEL_TEXT: Record<string, string> = { sms: '문자', call: '통화', naver: '네이버', naver_talktalk: '네이버 톡톡', kakao: '카카오톡' };
// ASSUMPTION: 원장 명령으로 생긴 카드(channel null)의 표시 낱말은 정본에 없어 모르는 값과 같은 "기타"로 둔다.
export const channelText = (channel: CardChannel) => (channel && CHANNEL_TEXT[channel]) ?? '기타';

/** 손님 표시: 이름이 없으면 번호. */
export const customerText = ({ name, phone }: CardCustomer) => name ?? (phone ? formatPhone(phone) : '이름·번호 없음');
