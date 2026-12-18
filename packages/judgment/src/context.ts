// A4 맥락 — 서버가 DB에서 모은 ContextBundle을 모델에 보낼 줄로 바꾼다(에이전트 설계 4절). 순수 함수, DB 없음.
// - 같은 상대의 앞 연락(채널 가리지 않음, 번호가 같을 때만), 대기 카드, 예정 예약, 메뉴, 14일 달력을 붙인다.
//   무엇을 모을지(72시간 + 카드·예약에 이어진 연락, 말소·격리·민감 제외)는 불러오는 쪽(context-loader)이 정한다.
// - 대기 카드·예정 예약은 c1·b1 같은 짧은 이름으로만 보낸다. 실제 ID는 openItemMap에 남겨 서버가 바꿔 끼운다.
// - 전화번호는 [연락처]로 가린다(S-R3). 고객 ID·매장 ID는 받을 칸이 없어 모델로 가지 않는다.
//   우리가 보낸 확정·안내 문자에는 고객 이름이 들어 있으므로, 불러오는 쪽이 maskNames에 그 이름을 넣으면 [고객]으로 가린다.
//   손님·원장이 직접 쓴 글의 이름은 그대로 둔다(이름 힌트를 읽어야 한다).
// - 토큰 예산을 넘으면 ① 오래된 앞 연락부터 ② 통화 요약을 더 짧게 ③ 예정 예약 5→3건 순서로 줄인다.
//   지금 연락 본문과 대기 카드는 자르지 않는다(설계 4-3절).
import { localAnchor } from './call-judgment.ts';

export type ContactChannel = 'sms' | 'kakao' | 'naver' | 'naver_talktalk' | 'call';
export type OpenCardKind = 'booking_registration' | 'inquiry' | 'booking_change' | 'booking_cancel';

export interface ThreadEntry {
  /** 연락 ID(inbound_contact.id 또는 sms_messages.id). 판정 결과의 contextIds로 남는다. */
  id: string;
  occurredAt: Date;
  channel: ContactChannel;
  /** customer 손님이 보냄 · owner 원장이 보냄 · system 우리 시스템이 보낸 확정·안내 문자 */
  from: 'customer' | 'owner' | 'system';
  /** 글 본문. 통화면 null이고 summary를 쓴다. */
  text: string | null;
  /** 앞 판정이 남긴 한 줄 요약(structured.summary). 통화는 전문 대신 이것만 보낸다. */
  summary: string | null;
  /** 본문에서 [고객]으로 가릴 이름(우리가 보낸 문자의 받는 고객 이름). 없으면 가리지 않는다. */
  maskNames?: readonly string[];
}

export interface OpenCard {
  id: string;
  kind: OpenCardKind;
  /** 카드가 가리키는 시각(등록은 제안 시각, 변경은 새 시각). 없으면 null. */
  startAt: Date | null;
  menuName: string | null;
  /** 카드에 붙은 확인 표시(시각 확인·메뉴 확인 등) — 원장이 볼 낱말 그대로. */
  checks: readonly string[];
}

export interface UpcomingAppointment {
  id: string;
  startAt: Date;
  menuName: string | null;
}

export interface ContextBundle {
  timeZone: string;
  current: { id: string; occurredAt: Date; channel: ContactChannel; from: 'customer' | 'owner'; text: string };
  thread: readonly ThreadEntry[];
  openCards: readonly OpenCard[];
  /** 번호로 확인된 고객일 때만 채운다. 앞으로 14일. */
  appointments: readonly UpcomingAppointment[];
  menuNames: readonly string[];
  /** 매장 휴무일(YYYY-MM-DD, 매장 시간대). */
  closedDates: readonly string[];
  knownCustomer: boolean;
}

export interface SerializedContext {
  /** 모델 user 메시지 본문. */
  text: string;
  /** c1·b1 → 실제 카드·예약 ID. */
  openItemMap: Record<string, string>;
  /** 판정에 실제로 보낸 연락 ID(지금 연락 포함). 카드가 무엇을 보고 만들어졌는지 남긴다. */
  contextIds: string[];
}

export const CONTEXT_TOKEN_BUDGET = 2500;
export const MAX_THREAD = 12;
export const MAX_APPOINTMENTS = 5;
const MIN_APPOINTMENTS = 3;
const SHORT_SUMMARY = 40;

const CHANNEL: Record<ContactChannel, string> = { sms: '문자', kakao: '카톡', naver: '네이버', naver_talktalk: '톡톡', call: '통화' };
const FROM: Record<ThreadEntry['from'], string> = { customer: '손님', owner: '원장', system: '매장 자동 문자' };
const CARD: Record<OpenCardKind, string> = { booking_registration: '등록', inquiry: '문의', booking_change: '변경', booking_cancel: '취소' };
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];

/** 한국 휴대폰·050·유선 번호 모양을 [연락처]로 바꾼다. 날짜(12/19)·시각(14:00)·금액은 건드리지 않는다. */
/** 받은 이름을 [고객]으로 바꾼다. 긴 이름부터 바꿔 짧은 이름이 긴 이름 안을 먼저 바꾸지 않게 한다. */
export function maskNames(text: string, names: readonly string[] = []): string {
  return [...new Set(names.map((n) => n.trim()).filter((n) => n.length > 0))]
    .sort((a, b) => b.length - a.length)
    .reduce((out, name) => out.split(name).join('[고객]'), text);
}

export function maskPhones(text: string): string {
  return text.replace(/(?<!\d)(?:\+82[\s-]?)?0(?:1[016789]|50\d|[2-6]\d?|70)[\s.-]?\d{3,4}[\s.-]?\d{4}(?!\d)/g, '[연락처]');
}

/** 대략의 토큰 수. 한글은 글자당 1토큰 안팎이라 넉넉하게 글자 수로 센다. */
export const estimateTokens = (text: string): number => text.length;

export function serializeContext(bundle: ContextBundle, budget: number = CONTEXT_TOKEN_BUDGET): SerializedContext {
  const openItemMap: Record<string, string> = {};
  const cardLines = bundle.openCards.map((card, i) => {
    const key = `c${i + 1}`;
    openItemMap[key] = card.id;
    const when = card.startAt ? ` · ${local(card.startAt, bundle.timeZone)}` : ' · 시각 없음';
    const checks = card.checks.length > 0 ? ` · ${card.checks.join(', ')}` : '';
    return `${key}: 대기 카드 · ${CARD[card.kind]}${when}${card.menuName ? ` ${card.menuName}` : ''}${checks}`;
  });
  const appointmentLine = (a: UpcomingAppointment, i: number) => `b${i + 1}: 예정 예약 · ${local(a.startAt, bundle.timeZone)}${a.menuName ? ` ${a.menuName}` : ''}`;
  let appointments = [...bundle.appointments].sort((a, b) => a.startAt.getTime() - b.startAt.getTime()).slice(0, MAX_APPOINTMENTS);
  let thread = [...bundle.thread].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).slice(-MAX_THREAD);
  let summaryLimit = Infinity;

  const render = () => {
    const lines = [
      `지금: ${localAnchor(bundle.current.occurredAt, bundle.timeZone)} (${bundle.timeZone})`,
      `달력: ${calendar(bundle.current.occurredAt, bundle.timeZone, bundle.closedDates)}`,
      `등록 고객: ${bundle.knownCustomer ? '예' : '아니오'}`,
      `메뉴: ${bundle.menuNames.length > 0 ? bundle.menuNames.join(', ') : '(없음)'}`,
      '',
      '대기 카드·예정 예약:',
      ...(cardLines.length + appointments.length === 0 ? ['(없음)'] : [...cardLines, ...appointments.map(appointmentLine)]),
      '',
      '앞 연락(오래된 것부터):',
      ...(thread.length === 0 ? ['(없음)'] : thread.map((entry) => threadLine(entry, bundle.timeZone, summaryLimit))),
      '',
      `지금 연락: [${local(bundle.current.occurredAt, bundle.timeZone)} ${CHANNEL[bundle.current.channel]} · ${FROM[bundle.current.from]}] ${maskPhones(bundle.current.text)}`,
    ];
    return lines.join('\n');
  };

  let text = render();
  while (estimateTokens(text) > budget) {
    if (thread.length > 0) thread = thread.slice(1);
    else if (summaryLimit === Infinity) summaryLimit = SHORT_SUMMARY;
    else if (appointments.length > MIN_APPOINTMENTS) appointments = appointments.slice(0, MIN_APPOINTMENTS);
    else break; // 더 줄일 수 없다. 지금 연락과 대기 카드는 자르지 않는다.
    text = render();
  }
  appointments.forEach((a, i) => { openItemMap[`b${i + 1}`] = a.id; });
  return { text, openItemMap, contextIds: [...thread.map((entry) => entry.id), bundle.current.id] };
}

function threadLine(entry: ThreadEntry, timeZone: string, summaryLimit: number): string {
  const head = `[${local(entry.occurredAt, timeZone)} ${CHANNEL[entry.channel]} · ${FROM[entry.from]}]`;
  if (entry.channel === 'call' || entry.text === null) {
    const summary = entry.summary ?? '(요약 없음)';
    return `${head} 통화 요약: ${maskPhones(summary.length > summaryLimit ? `${summary.slice(0, summaryLimit)}…` : summary)}`;
  }
  return `${head} ${maskPhones(maskNames(entry.text, entry.maskNames))}`;
}

function parts(at: Date, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const weekday = WEEKDAY[new Date(`${ymd}T00:00:00Z`).getUTCDay()];
  return { ymd, month: Number(p.month), day: Number(p.day), weekday, hm: `${p.hour}:${p.minute}` };
}

/** "12/19(토) 14:00" */
function local(at: Date, timeZone: string): string {
  const p = parts(at, timeZone);
  return `${p.month}/${p.day}(${p.weekday}) ${p.hm}`;
}

/** 오늘부터 14일: "12/17(목) 12/18(금) 12/21(월·휴무) …" */
function calendar(now: Date, timeZone: string, closedDates: readonly string[]): string {
  const today = parts(now, timeZone).ymd;
  const start = new Date(`${today}T00:00:00Z`).getTime();
  const days: string[] = [];
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(start + i * 86_400_000);
    const ymd = d.toISOString().slice(0, 10);
    const closed = closedDates.includes(ymd) ? '·휴무' : '';
    days.push(`${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEKDAY[d.getUTCDay()]}${closed})`);
  }
  return days.join(' ');
}
