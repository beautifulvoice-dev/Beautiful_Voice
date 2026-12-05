// 고객 지갑(S4, 설계 13 · rev.3.1 §4.3 D-4) 화면 모양. 계약 타입을 그대로 쓰고, 화면 글자만 여기서 정한다.
import type { CustomerWalletEntry as WalletEntry, CustomerWalletSummary as WalletSummary, PassSummary, WalletEntryLabel } from '@bv/contracts';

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

/** 서버 오류 → 원장이 알아들을 문구. 결과를 모르면(연결 끊김·5xx) 같은 키로 다시 보내게 한다. */
export type WalletProblem = { message: string; resultUnknown?: boolean; reload?: boolean };
