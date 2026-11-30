// 홈 완료 카드(S6) 화면이 쓰는 API 모양과 차감 표시. 실제 HTTP 연결(httpApi.ts)은 서버 PR이 머지된 뒤 붙인다.
import type {
  CompletionAction, CompletionActionPage, CompletionExpectedDeduction, CompletionPlan, CompletionPreview,
  CompletionPreviewRequest, CompletionResolveRequest, CompletionResolveResult,
} from '@bv/contracts';

/** 상세의 번호 칸과 횟수권 고르기에 쓰는 값. */
export interface CompletionContact {
  phone: string | null;
  /** 차감 [변경] 드롭다운에 잔액과 함께 보인다(시안: "윤곽관리 10회권 (현재 6회)", "선불금 (현재 320,000원)"). */
  passes: { id: string; name: string; remaining: number }[];
  prepaidBalance: number;
}

export interface ActionsApi {
  list(): Promise<CompletionActionPage>;
  preview(id: string, request: CompletionPreviewRequest): Promise<CompletionPreview>;
  resolve(id: string, request: CompletionResolveRequest, key: string): Promise<CompletionResolveResult>;
  /** ASSUMPTION: 완료 카드 계약에는 번호·횟수권 목록이 없다 — 실제 연결은 고객 상세·지갑 API를 읽는다. */
  contact(card: CompletionAction): Promise<CompletionContact>;
}

export const deductionText = ({ instrument, quantity }: CompletionPlan) =>
  instrument === 'pass' ? `횟수권 ${quantity}회 차감` : instrument === 'prepaid' ? `선불금 ${quantity.toLocaleString('ko-KR')}원 차감` : '차감 생략';

export function expectedDeduction(plan: CompletionPlan): CompletionExpectedDeduction | undefined {
  if (plan.instrument === 'pass') return plan.passId ? { instrument: 'pass', passId: plan.passId, quantity: plan.quantity } : undefined;
  return plan.instrument === 'prepaid' ? { instrument: 'prepaid', quantity: plan.quantity } : { instrument: 'skipped', quantity: 0 };
}
