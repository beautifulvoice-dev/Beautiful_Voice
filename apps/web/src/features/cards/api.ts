// 홈의 예약·문의 카드(F01) 화면이 기대하는 모양 — 설계 20 §3-1.
// ASSUMPTION: S05(주드) 계약 전 웹 가정. 계약이 나오면 @bv/contracts 타입으로 바꾸고 http 구현을 붙인다(F01-c).
import type { BookingWarning, CompletionActionPage } from '@bv/contracts';
import { formatPhone } from '@/features/customers/model';

export type CardChannel = 'sms' | 'call' | 'naver';

export interface CardCustomer {
  /** 매장 고객과 연결됐으면 그 id. null = 처음 보는 손님 — 수락할 때 서버가 등록한다. */
  id: string | null;
  /** null = 빈 칸. */
  name: string | null;
  phone: string | null;
}

interface CardBase {
  id: string;
  status: 'pending';
  cardVersion: number;
  channel: CardChannel;
  /** 연락을 받은 시각(UTC ISO). */
  receivedAt: string;
  summary: string;
  customer: CardCustomer;
}

export interface BookingCard extends CardBase {
  kind: 'booking_registration';
  /** null = 빈 칸. */
  startAt: string | null;
  /** null = 서버 기본(메뉴 기본 → 60분). */
  durationMin: number | null;
  /** null = 빈 칸(필수 아님 — 나중에 캘린더에서 채운다). */
  menu: { id: string; name: string } | null;
  /** 규칙 날짜와 모델 날짜가 다르다 — 원장이 고르기 전에는 수락할 수 없다. */
  timeCheck: { ruleStartAt: string | null; modelStartAt: string | null } | null;
  warnings: BookingWarning[];
}

export interface InquiryCard extends CardBase {
  kind: 'inquiry';
  /** 손님이 말한 날짜·시간. "됩니다" 답장에 미리 채운다. */
  askedStartAt: string | null;
  /** 서버의 겹침 판정으로 고른 추천 템플릿. */
  suggestedReply: 'available' | 'other_time';
}

export type HomeCard = BookingCard | InquiryCard;

/** 홈 목록 한 쪽: 완료·보완 카드(계약)에 예약·문의 카드가 같은 목록으로 섞여 온다(설계 20 D1). */
export interface HomePage {
  items: (CompletionActionPage['items'][number] | HomeCard)[];
  nextCursor: string | null;
}

/** 원장이 손댄 칸만 보낸다 — 서버가 카드 값과 비교해 "그대로 / 고쳐서 수락"을 가른다. */
export interface BookingAcceptRequest {
  cardVersion: number;
  changes: Partial<{ customerName: string; customerPhone: string; startAt: string }>;
}

export interface BookingAcceptResult {
  outcome: 'accepted';
  appointmentId: string;
  customerId: string;
  startAt: string;
  warnings: BookingWarning[];
}

export interface CardsApi {
  accept(id: string, request: BookingAcceptRequest, key: string): Promise<BookingAcceptResult>;
  // ASSUMPTION: 문의 완료·카드 치우기 요청 모양은 S05(주드) 계약 전 웹 가정(D-117, M5-F2). 둘 다 카드를 대기 목록에서 내린다.
  /** 문의 카드 [문자 앱 열기] = 답장하러 감 → 완료(정본 M5-R10, D-117). */
  complete(id: string, cardVersion: number, key: string): Promise<void>;
  /** 예약·문의 카드 [치우기] — 3초 실행 취소가 지난 뒤에만 보낸다(S3-R3). */
  dismiss(id: string, cardVersion: number, key: string): Promise<void>;
}

export const isHomeCard = (item: HomePage['items'][number]): item is HomeCard =>
  item.kind === 'booking_registration' || item.kind === 'inquiry';

export const channelText: Record<CardChannel, string> = { sms: '문자', call: '통화', naver: '네이버' };

/** 손님 표시: 이름이 없으면 번호. */
export const customerText = ({ name, phone }: CardCustomer) => name ?? (phone ? formatPhone(phone) : '이름·번호 없음');
