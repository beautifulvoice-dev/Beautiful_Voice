// A3 선별 — 받은 글 연락을 모델에 보내기 전에 규칙으로 거른다. 모델 호출 0(v2.6.2 agent 명세 2.1절 ③, 2.2절 거름 사유).
// 순수 함수다. 손님 찾기·대기 카드·우리 시스템이 보낸 문자는 호출부(판정 작업자)가 DB에서 읽어 넘긴다.
// 거르는 순서: 민감 → 메아리 → 원장 발신 → 카카오 단체방 → 스팸 6종 → 네이버 → 반응 알림 → 낱말 관문(카카오·저장된 비고객·모르는 번호).
// - 민감 글은 수집이 저장 전에 가린다. 여기서는 닫기만 하고, 어떤 길로도 모델에 보내지 않으려고 맨 앞에 둔다(S-R3).
// - 등록 고객이거나 같은 상대의 대기 카드가 있으면 낱말 관문 없이 판정으로 보낸다. 파일럿은 모르는 번호의 낯선 말투를
//   낱말 관문에서 놓쳤다(설계 1-1절 ②). 그래서 관문 낱말은 넓게 잡고, 관문은 모르는 상대에게만 쓴다.
// - "5분 늦어요", "주차 되나요"는 거르지 않는다. 등록 고객이면 판정 뒤 맥락으로 남는다(설계 1-1절 ⑥, T-09·T-10).
// 결과에는 거름 사유 코드만 담는다. 손님 글은 담지 않는다.

export type ScreeningChannel = 'sms' | 'kakao' | 'naver' | 'naver_talktalk';

export interface ScreeningInput {
  channel: ScreeningChannel;
  direction: 'inbound' | 'outbound';
  /** 수집이 저장한 본문. 민감 글이면 가림 문구다. */
  text: string;
  /** 폰 알림에 보인 이름(문자 보낸 곳, 카카오 표시 이름). 이것만으로 고객을 잇지 않는다. */
  senderLabel: string | null;
  /** 수집이 인증번호·금융 글로 보고 본문을 가렸다. */
  sensitiveRedacted: boolean;
  /** 번호로 확인된 명단 고객. 카카오 표시 이름이 같다는 것만으로는 false다(I-56). */
  knownCustomer: boolean;
  /** 폰 연락처에 저장된 번호. 옛 앱은 보내지 않아 null이다. */
  isSavedContact: boolean | null;
  /** 같은 상대(같은 번호, 카카오는 같은 대화)의 대기 카드가 있다. */
  hasOpenCard: boolean;
  /** 카카오 단체방·오픈채팅. 수집이 알려 주지 않으면 null이고, 그때는 1:1로 본다. ASSUMPTION: 수집 계약에 칸이 생기면 채운다. */
  kakaoGroupChat: boolean | null;
  /** 같은 상대에게 우리 시스템이 최근 보낸 문자 본문(crm.sms_messages). 폰에 다시 잡힌 메아리를 알아보는 데 쓴다. */
  recentSystemSmsBodies: readonly string[];
  /** 상대가 우리 대표 번호다(D-37). 원장이 거기로 보낸 글은 손님 예약의 근거가 아니다. 없으면 false. */
  relayNumber?: boolean;
  /** 켜진 메뉴 이름(별칭 포함). 메뉴 이름이 나오면 예약 낱말로 센다. */
  menuNames: readonly string[];
}

export type ScreeningFilterReason =
  | 'echo' | 'outbound_context' | 'sensitive_redacted'
  | 'spam_regex' | 'spam_carrier' | 'spam_finance' | 'spam_public_alert' | 'spam_delivery' | 'spam_shopping'
  | 'kakao_group' | 'kakao_no_booking_clue' | 'naver_non_booking' | 'keyword_gate_no_llm' | 'saved_non_customer_private';

export type ScreeningResult =
  /** 모델 판정으로 보낸다. why는 행동 기록용 코드다. */
  | { action: 'judge'; why: 'known_customer' | 'open_card' | 'booking_word' | 'owner_schedule' }
  /** 네이버 예약 알림은 모델이 아니라 네이버 규칙(A8)이 읽는다. */
  | { action: 'naver_rules' }
  /** 카드 없이 닫는다. context는 다음 판정의 맥락으로 남고, ignored는 말소 시계를 탄다. */
  | { action: 'close'; status: 'ignored' | 'context'; filterReason: ScreeningFilterReason };

const close = (status: 'ignored' | 'context', filterReason: ScreeningFilterReason): ScreeningResult => ({ action: 'close', status, filterReason });

export function screenContact(input: ScreeningInput): ScreeningResult {
  const text = clean(input.text);
  const label = clean(input.senderLabel ?? '');

  if (input.sensitiveRedacted) return close('ignored', 'sensitive_redacted');
  if (input.recentSystemSmsBodies.some((sent) => sameBody(sent, text))) return close('ignored', 'echo');
  if (input.direction === 'outbound') {
    // 원장이 보낸 글은 날짜·시각 근거가 뚜렷할 때만 판정한다(승인 후보 카드, K-R7). 나머지("네~~")는 맥락.
    return !input.relayNumber && hasScheduleCue(text) ? { action: 'judge', why: 'owner_schedule' } : close('context', 'outbound_context');
  }
  if (input.channel === 'kakao' && input.kakaoGroupChat === true) return close('ignored', 'kakao_group');

  const spam = classifySpam(input.channel, label, text, input.knownCustomer);
  if (spam) return close('ignored', spam);
  if (input.channel === 'naver') return NAVER_REPORT.test(`${label} ${text}`) ? close('ignored', 'naver_non_booking') : { action: 'naver_rules' };

  if (input.knownCustomer) return { action: 'judge', why: 'known_customer' };
  if (input.hasOpenCard) return { action: 'judge', why: 'open_card' };
  // ASSUMPTION: "메시지에 하트 표시함" 같은 반응 알림은 대기 카드가 없으면 예약 낱말이 없는 글과 같이 닫는다.
  if (!REACTION.test(text) && hasBookingWord(text, input.menuNames)) return { action: 'judge', why: 'booking_word' };

  if (input.channel === 'kakao') return close('ignored', 'kakao_no_booking_clue');
  if (input.isSavedContact === true) return close('ignored', 'saved_non_customer_private');
  return close('ignored', 'keyword_gate_no_llm');
}

// ── 글 다듬기 ──

const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]/g;
const clean = (raw: string): string => raw.normalize('NFC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
const compact = (raw: string): string => clean(raw).replace(/\s+/g, '').toLowerCase();

/** 폰이 앞뒤에 붙이는 [Web발신]·공백 차이는 무시하고 본문이 같은지 본다. */
function sameBody(sent: string, received: string): boolean {
  const strip = (s: string) => compact(s).replace(/\[(?:web|웹)발신\]/g, '');
  const a = strip(sent);
  return a.length > 0 && a === strip(received);
}

// ── 낱말 관문 ──
// 놓치지 않는 쪽으로 넓게 잡는다. 띄어쓰기를 지운 글에서 찾는다.

const BOOKING_WORDS = [
  '예약', '방문', '관리', '시술', '케어', '상담', '자리', '빈시간', '비어', '받고싶', '받으러', '받을수',
  '가능', '되나요', '될까요', '돼요', '되는지', '되세요', '몇시', '언제', '시간되', '시간있', '영업', '여나요', '쉬는날', '휴무',
  '갈게', '갈께', '가도', '가려고', '들를', '들릴', '찾아뵙', '뵐게', '뵙겠',
  '취소', '변경', '바꿔', '바꿀', '바꾸', '미뤄', '미룰', '옮겨', '옮길', '당겨', '당길', '못갈', '못가', '늦을', '늦어',
  '오늘', '내일', '모레', '글피', '이번주', '다음주', '담주', '주말', '오전', '오후', '저녁', '점심',
  '월요일', '화요일', '수요일', '목요일', '금요일', '토요일', '일요일',
  '원장님', '사장님', '선생님', '쌤', '실장님',
  '가격', '얼마', '비용', '금액', '횟수권', '회원권', '정액권', '이용권', '남은',
];

const DATE_TIME = [/\d{1,2}시/, /\d{1,2}:\d{2}/, /\d{1,2}월\d{1,2}일/, /(?<!\d)\d{1,2}\/\d{1,2}(?!\d)/, /\d{1,2}일/];

export function hasBookingWord(text: string, menuNames: readonly string[]): boolean {
  const flat = compact(text);
  if (flat === '') return false;
  if (BOOKING_WORDS.some((word) => flat.includes(word)) || DATE_TIME.some((re) => re.test(flat))) return true;
  return menuNames.some((name) => {
    const menu = compact(name);
    return menu.length > 0 && flat.includes(menu);
  });
}

/** 원장 발신이 예약 근거로 쓸 만한가: 날짜나 시각이 있다. */
function hasScheduleCue(text: string): boolean {
  const flat = compact(text);
  return DATE_TIME.some((re) => re.test(flat)) || /(?:오늘|내일|모레|다음주|[월화수목금토일]요일)/.test(flat);
}

// ── 스팸 6종 ──

const REACTION = /^(?:["“][^"”]{0,400}["”]\s*)?(?:(?:메시지|사진|이미지)\s*)?에\s.{0,40}(?:표시함|반응|추가함|남김|표시했습니다)\.?$|^(?:Loved|Liked|Disliked|Laughed at|Emphasized|Questioned)\s+[“"'].+[”"']\.?$/iu;
const AD_FRAME = /\[(?:광고|web발신|웹발신|국제발신|국외발신)\]|\(광고\)|무료\s*수신\s*거부|수신\s*거부\s*080|<\s*제목\s*:/i;
const EXPLICIT_AD = /\[광고\]|\(광고\)|무료\s*수신\s*거부|수신\s*거부\s*080/;
const SALON_TONE = /(?=.*(?:예약|관리|시술|케어|원장님|피부|왁싱|마사지))(?=.*(?:[?？]|가능|되나요|될까요|할게요|갈게요|부탁|변경|취소))/s;
const PUBLIC_ALERT = /CMAS|긴급\s*재난|위급\s*재난|재난\s*문자|안전\s*안내|실종\s*경보|민방위|\[(?:행정안전부|기상청|산림청)\]/i;
const CARRIER = /(?:SK\s*텔레콤|SKT|T\s*월드|T\s*world|T\s*멤버십|KT|케이티|LG\s*U\+|LGU\+|유플러스|U\+\s*멤버십)/i;
const COURIER = /대한통운|CJ\s*택배|한진\s*택배|롯데\s*택배|우체국\s*택배|로젠\s*택배|경동\s*택배|편의점\s*택배|쿠팡\s*로켓/;
const COURIER_TEMPLATE = /(?:운송장|송장)\s*번호|상품\s*집하|집배송|배송\s*(?:완료|출발|예정|시작)|택배\s*(?:도착|보관)|문\s*앞에\s*(?:두었|놓았)/;
const SHOPPING = /쿠팡|Coupang|배달의\s*민족|배민|요기요|컬리|Kurly|무신사|올리브영|SSG|G마켓|지마켓|옥션|11번가|알리\s*익스프레스|AliExpress|테무|Temu/i;
const FINANCE_LABEL = /^(?:토스|Toss|토스\s*뱅크|토스\s*페이|카카오\s*뱅크|카카오\s*페이|케이\s*뱅크|네이버\s*페이|페이코|PAYCO)$|(?:은행|카드|뱅크|증권|생명|화재|손해보험|저축은행|새마을금고|신협|캐피탈)$/i;
const FINANCE_BODY = /대출|금리|한도\s*조회|오픈뱅킹|보이스피싱\s*피해\s*예방/;
const GENERIC_AD = /분양|투자|수익률|주식\s*리딩|코인/;
const NAVER_REPORT = /(?:주간|월간|통계|광고\s*성과)\s*리포트|리포트가\s*발행|리뷰가\s*(?:등록|작성)|공지사항/;
/** 숫자·기호만으로 된 표시 이름은 개인 번호다(보낸 곳 이름이 아니다). */
const NUMERIC_LABEL = /^[+(\d][\d\s\-().]*$/;

function classifySpam(channel: ScreeningChannel, label: string, text: string, knownCustomer: boolean): ScreeningFilterReason | null {
  if (text === '') return null;
  // 등록 고객이 보낸 글은 [광고]가 붙은 경우만 스팸으로 본다(고객이 택배·카드 이야기를 해도 문의일 수 있다).
  if (knownCustomer) return EXPLICIT_AD.test(text) ? 'spam_regex' : null;
  if (channel === 'naver') return null;
  const businessLabel = label !== '' && !NUMERIC_LABEL.test(label);
  const framed = AD_FRAME.test(text);
  const salon = !framed && SALON_TONE.test(text);

  if (PUBLIC_ALERT.test(`${label} ${text}`)) return 'spam_public_alert';
  if ((businessLabel && CARRIER.test(label)) || (framed && CARRIER.test(text))) return 'spam_carrier';
  if ((businessLabel && COURIER.test(label)) || (!salon && COURIER_TEMPLATE.test(text))) return 'spam_delivery';
  if ((businessLabel && SHOPPING.test(label)) || (framed && SHOPPING.test(text))) return 'spam_shopping';
  if ((businessLabel && FINANCE_LABEL.test(label) && !salon) || (!salon && FINANCE_BODY.test(text))) return 'spam_finance';
  if (EXPLICIT_AD.test(text) || (!salon && GENERIC_AD.test(text))) return 'spam_regex';
  return null;
}
