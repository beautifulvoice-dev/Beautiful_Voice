// 홈 완료 카드(S6) 화면이 쓰는 API 모양과 차감 표시. 실제 연결은 httpApi.ts, 고르기는 useActionsApi.ts.
import type {
  CompletionAction, CompletionActionPage, CompletionExpectedDeduction, CompletionPlan, CompletionPreview,
  CompletionPreviewRequest, CompletionResolveRequest, CompletionResolveResult, ConfirmedDeduction, FillInRequest, FollowUpAction,
} from '@bv/contracts';

/** 상세의 번호 칸과 횟수권 고르기에 쓰는 값. */
export interface CompletionContact {
  phone: string | null;
  /** 차감 [변경] 드롭다운에 잔액과 함께 보인다(시안: "윤곽관리 10회권 (현재 6회)", "선불금 (현재 320,000원)"). */
  passes: { id: string; name: string; remaining: number }[];
  prepaidBalance: number;
}

export interface ActionsApi {
  list(cursor?: string): Promise<CompletionActionPage>;
  preview(id: string, request: CompletionPreviewRequest): Promise<CompletionPreview>;
  resolve(id: string, request: CompletionResolveRequest, key: string): Promise<CompletionResolveResult>;
  /** S6-12 [빈칸 채우기]·[다시 보내기] 카드 보완 발송 — 같은 /resolve에 action=submit_fill_in. */
  fillIn(id: string, request: FillInRequest, key: string): Promise<CompletionResolveResult>;
  /** ASSUMPTION: 완료 카드 계약에는 번호·횟수권 목록이 없다 — 실제 연결은 고객 상세·지갑 API를 읽는다. */
  contact(card: CompletionAction): Promise<CompletionContact>;
}

export const deductionText = ({ instrument, quantity }: CompletionPlan) =>
  instrument === 'pass' ? `횟수권 ${quantity}회 차감` : instrument === 'prepaid' ? `선불금 ${quantity.toLocaleString('ko-KR')}원 차감` : '차감 생략';

export function expectedDeduction(plan: CompletionPlan): CompletionExpectedDeduction | undefined {
  if (plan.instrument === 'pass') return plan.passId ? { instrument: 'pass', passId: plan.passId, quantity: plan.quantity } : undefined;
  return plan.instrument === 'prepaid' ? { instrument: 'prepaid', quantity: plan.quantity } : { instrument: 'skipped', quantity: 0 };
}

/** 보완 카드 종류별 한 줄(목록·상세 제목). 시안 W-1 "연락처 채우기 · 전화번호 1칸 누락". */
export const followUpTitle: Record<FollowUpAction['category'], string> = {
  missing_phone: '연락처 채우기', invalid_phone: '연락처 고치기', missing_template: '문자 양식 채우기',
  invalid_template: '문자 양식 고치기', phone_changed: '새 번호로 다시 보내기', merge_customers: '같은 번호 고객 확인',
};

export const followUpReason: Record<FollowUpAction['category'], string> = {
  missing_phone: '전화번호가 없어 사후 문자를 아직 못 보냈어요.',
  invalid_phone: '전화번호가 올바르지 않아 사후 문자를 아직 못 보냈어요.',
  missing_template: '사후 문자 양식이 없어 아직 못 보냈어요.',
  invalid_template: '사후 문자 양식에 고칠 곳이 있어 아직 못 보냈어요.',
  phone_changed: '번호가 바뀌어 승인한 사후 문자가 나가지 않았어요.',
  merge_customers: '입력한 번호를 다른 고객이 쓰고 있어요.',
};

/** 승인 때 확정한 차감(보완 카드). */
export function confirmedText(deduction: ConfirmedDeduction | undefined): string | null {
  if (!deduction) return null;
  if (deduction.kind === 'amount') return `선불금 ${deduction.amount.toLocaleString('ko-KR')}원 차감 · 잔액 ${deduction.walletBalance.toLocaleString('ko-KR')}원`;
  if (deduction.kind === 'sessions') return `${deduction.passName} ${deduction.sessions}회 차감 · 남은 ${deduction.remainingSessions}회`;
  return '차감 없음';
}
