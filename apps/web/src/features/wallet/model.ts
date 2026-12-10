// 고객 지갑(S4, 설계 13 · rev.3.1 §4.3 D-4) 화면 모양. 계약 타입을 그대로 쓰고, 화면 글자만 여기서 정한다.
import type {
  CustomerWalletEntry as WalletEntry, CustomerWalletSummary as WalletSummary, DeductCancelWarning, PassSummary, WalletEntryLabel,
} from '@bv/contracts';
import { applyEntryEdit, type EditLabel } from '@bv/wallet';
import { formatNoteTime } from '@/features/customers/model';

export type { PassSummary, WalletEntry, WalletSummary };

/** 거래 내역을 펼칠 항목: 선불금 또는 횟수권 하나. */
export type WalletItem = { unitType: 'amount' } | { unitType: 'sessions'; passId: string };

export const itemKey = (item: WalletItem) => (item.unitType === 'amount' ? 'amount' : `pass:${item.passId}`);

/** 거래 종류 화면 글자(§4.3 표). refund는 현금 반환과 헷갈리지 않게 "보상 적립". */
export const LABEL_TEXT: Record<WalletEntryLabel, string> = {
  payment: '결제',
  deduct: '차감',
  opening_balance: '장부에서 옮김',
  refund: '보상 적립',
  deduct_cancel: '차감취소',
  payment_cancel: '결제취소',
};

const won = new Intl.NumberFormat('ko-KR');

/** 320000 → "320,000원", 6 → "6회". 음수도 그대로(-30,000원). */
export function formatValue(unitType: 'amount' | 'sessions', value: number): string {
  return unitType === 'amount' ? `${won.format(value)}원` : `${won.format(value)}회`;
}

/** 거래 한 줄의 부호 있는 값: "+10회", "-30,000원". */
export function formatDelta(unitType: 'amount' | 'sessions', delta: number): string {
  return `${delta > 0 ? '+' : ''}${formatValue(unitType, delta)}`;
}

/** 거래 한 줄: "11월 18일(수) 오후 4:10 차감 -4회" — 버튼 이름과 창 안내에 같이 쓴다. */
export const entryLine = (entry: WalletEntry) => `${formatNoteTime(entry.createdAt)} ${LABEL_TEXT[entry.label]} ${formatDelta(entry.unitType, entry.signedDelta)}`;

/** 가짜 저장소용 — 서버와 같은 값. */
export { DEDUCT_CANCEL_WINDOW_MS } from '@bv/wallet';

/** [차감취소]를 보일까: 서버가 준 마감 전인 줄만. 최종 판정은 서버가 한다. */
export function canCancel(entry: WalletEntry, now = Date.now()): boolean {
  return entry.cancellableUntil !== null && now < Date.parse(entry.cancellableUntil);
}

/** 지갑 쓰기 뒤 원장에게만 보이는 안내: 한 일 + 그 회차 사후 문자가 어떻게 됐는지. 손님에게는 아무것도 보내지 않는다(카본 12/06 결정 10). */
function notice(done: string, warnings: DeductCancelWarning[], alreadySent: string): string {
  const has = (code: DeductCancelWarning['code']) => warnings.some((w) => w.code === code);
  const lines = [done];
  if (has('POST_VISIT_CANCELLED')) lines.push('보내기 전이던 사후 문자도 취소했어요.');
  // 보완 카드는 아직 문자가 없던 회차다(번호·양식이 없거나 번호가 바뀜). 문자를 취소했다고 하면 사실과 다르다.
  if (has('POST_VISIT_FOLLOW_UP_DISMISSED')) lines.push('아직 못 보낸 사후 문자의 보완 카드(연락처 채우기 등)도 치웠어요.');
  // sent는 통신사가 받았다는 뜻이지 손님이 받았다는 확인은 아니다.
  if (has('POST_VISIT_ALREADY_SENT')) lines.push(alreadySent);
  if (has('POST_VISIT_SEND_UNCONFIRMED')) lines.push('차감 안내 문자의 발송 여부를 확인할 수 없어요. 필요하면 손님에게 직접 알려 주세요.');
  return lines.join(' ');
}

/** 차감취소 뒤 안내(설계 18). */
export const cancelNotice = (warnings: DeductCancelWarning[]) => notice('차감을 취소했어요. 관리 완료는 그대로예요.', warnings,
  '차감 안내 문자는 이미 발송 요청이 접수됐어요. 필요하면 손님에게 직접 알려 주세요.');

/** 고치기·지움 뒤 안내(D-138·D-151): 완료 카드 차감이면 안 나간 사후 문자는 서버가 취소했고, 이미 나간 문자는 고쳐지지 않는다. */
export const patchNotice = (voided: boolean, warnings: DeductCancelWarning[]) => notice(voided ? '거래를 지웠어요.' : '거래를 고쳤어요.', warnings,
  '이미 발송된 사후 문자의 잔액·횟수 안내와 달라집니다.');

/** 고칠 때 고를 수 있는 종류 — 서버와 같은 규칙(같은 부호끼리만). 하나 이하면 종류를 못 바꾸는 거래다(예약에 딸림·장부에서 옮김). */
export function editLabels(entry: WalletEntry): EditLabel[] {
  return (['payment', 'refund', 'deduct', 'payment_cancel'] as const).filter((label) => applyEntryEdit(entry, { label }).ok);
}

/** 서버 오류 → 원장이 알아들을 문구. 결과를 모르면(연결 끊김·5xx) 같은 키로 다시 보내게 한다. */
export type WalletProblem = { message: string; resultUnknown?: boolean; reload?: boolean };
