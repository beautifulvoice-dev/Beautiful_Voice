import type {
  CompletionAction, CompletionActionPage, CompletionExpectedDeduction, CompletionPlan, CompletionPreview,
  CompletionPreviewRequest, CompletionResolveRequest, CompletionResolveResult,
} from '@bv/contracts';
import { HttpError } from '@/lib/http';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pass = { instrument: 'pass', passId: id(80), rank: 1, quantity: 1 } as const;
const prepaid = { instrument: 'prepaid', rank: 2, quantity: 30_000 } as const;
const skipped = { instrument: 'skipped', rank: 3, quantity: 0 } as const;
const cases: [number, number, string, CompletionPlan, CompletionAction['warnings']][] = [
  [2, 100, '수분 관리', prepaid, [{ code: 'INSUFFICIENT_BALANCE', projectedBalance: -10_000 }]],
  [1, 100, '윤곽 관리', pass, [{ code: 'MENU_MISMATCH' }]],
  [3, 100, '진정 관리', { ...skipped, rank: 1, needsChoice: true }, []],
  [4, 100, '보습 관리', skipped, [{ code: 'missing_phone' }]],
  [5, 100, '탄력 관리', skipped, [{ code: 'missing_template' }]],
  [6, 90, '두피 관리', skipped, []],
];
const cards: CompletionAction[] = cases.map(([n, priorityRank, menuName, deduction, warnings]) => ({
  id: id(n), appointmentId: id(n + 10), customerId: id(n + 20), kind: 'completion_cycle', status: 'pending',
  cardVersion: 1, customerVersion: 1, priorityRank, customerName: `고객${' ABCDEF'[n]}`,
  appointmentStartAt: `2026-12-01T${String(n + 4).padStart(2, '0')}:00:00Z`, menuName, deduction, warnings,
}));

export const demoPassId = pass.passId;
export const demoPhone = (cardId: string) => cardId === id(4) ? '' : '010-0000-0000';
export const deductionText = ({ instrument, quantity }: CompletionPlan) =>
  instrument === 'pass' ? `횟수권 ${quantity}회 차감` : instrument === 'prepaid' ? `선불금 ${quantity.toLocaleString('ko-KR')}원 차감` : '차감 생략';

export function expectedDeduction(plan: CompletionPlan): CompletionExpectedDeduction | undefined {
  if (plan.instrument === 'pass') return plan.passId ? { instrument: 'pass', passId: plan.passId, quantity: plan.quantity } : undefined;
  return plan.instrument === 'prepaid' ? { instrument: 'prepaid', quantity: plan.quantity } : { instrument: 'skipped', quantity: 0 };
}

export interface ActionsApi {
  list(): Promise<CompletionActionPage>;
  preview(id: string, request: CompletionPreviewRequest): Promise<CompletionPreview>;
  resolve(id: string, request: CompletionResolveRequest, key: string): Promise<CompletionResolveResult>;
}

export function createMockActions(): ActionsApi {
  const pending = new Map(cards.map((card) => [card.id, card]));
  const replays = new Map<string, CompletionResolveResult>();
  const get = (cardId: string, request: CompletionPreviewRequest) => {
    const card = pending.get(cardId);
    if (!card || request.cardVersion !== card.cardVersion || request.customerVersion !== card.customerVersion) {
      throw new HttpError(409, 'VERSION_CONFLICT');
    }
    return card;
  };
  const preview: ActionsApi['preview'] = async (cardId, request) => {
    const card = get(cardId, request);
    const override = request.walletOverride;
    const deduction: CompletionPlan = !override ? card.deduction : override.instrument === 'pass' && override.sessions
      ? { ...pass, passId: override.passId, quantity: override.sessions }
      : override.instrument === 'prepaid' && override.amount ? { ...prepaid, quantity: override.amount } : skipped;
    const phone = request.customerPhone === undefined ? demoPhone(cardId) : request.customerPhone;
    const warnings = override ? [] : card.warnings.filter(({ code }) => code !== 'missing_phone');
    if (!phone) warnings.push({ code: 'missing_phone' });
    if (cardId === id(5) && !warnings.some(({ code }) => code === 'missing_template')) warnings.push({ code: 'missing_template' });
    const valid = cardId !== id(5) && !deduction.needsChoice;
    const renderedPreview = valid ? `${request.customerName ?? card.customerName}님, 오늘 받으신 ${card.menuName} 안내예요.\n${deductionText(deduction)}이 반영될 예정이에요.` : '';
    const byteLength = Array.from(renderedPreview).reduce((total, char) => total + (char.charCodeAt(0) > 127 ? 2 : 1), 0);
    const templateSlot = deduction.instrument === 'pass' ? 'post_session' : deduction.instrument === 'prepaid' ? 'post_amount' : 'post_general';
    return { renderedPreview, byteLength, messageType: valid ? byteLength > 90 ? 'LMS' : 'SMS' : null, valid, deduction,
      templateSlot, templateId: valid ? id(90) : null, missingVariables: [], warnings,
      cardVersion: card.cardVersion, customerVersion: card.customerVersion };
  };
  return {
    list: async () => ({ items: [...pending.values()].sort((a, b) => b.priorityRank - a.priorityRank
      || a.appointmentStartAt.localeCompare(b.appointmentStartAt) || a.id.localeCompare(b.id)), nextCursor: null }),
    preview,
    async resolve(cardId, request, key) {
      const replay = replays.get(key);
      if (replay) return replay;
      const card = get(cardId, request);
      if (cardId === id(2) && !request.walletOverride && card.deduction.quantity === 30_000) {
        pending.set(cardId, { ...card, deduction: { ...prepaid, quantity: 40_000 }, warnings: [{ code: 'INSUFFICIENT_BALANCE', projectedBalance: -20_000 }] });
        throw new HttpError(409, 'COMPLETION_PREVIEW_REQUIRED', { reason: 'AMOUNT_CHANGED' });
      }
      if (request.customerPhone?.replaceAll('-', '') === '01000000009') {
        return { outcome: 'needs_input', cardStatus: 'pending', cardVersion: card.cardVersion, choiceCard: { id: id(98), kind: 'choice', category: 'merge_customers' } };
      }
      const { deduction, warnings } = await preview(cardId, request);
      const applied = deduction && expectedDeduction(deduction);
      if (!applied || deduction?.needsChoice) throw new HttpError(422, 'VALIDATION_FAILED');
      const expected = request.expectedDeduction;
      if (expected && !request.walletOverride && (expected.instrument !== applied.instrument || expected.passId !== applied.passId || expected.quantity !== applied.quantity)) {
        throw new HttpError(409, 'COMPLETION_PREVIEW_REQUIRED', {
          reason: expected.instrument !== applied.instrument || expected.passId !== applied.passId ? 'INSTRUMENT_CHANGED' : 'AMOUNT_CHANGED',
        });
      }
      const reason = warnings.find(({ code }) => code === 'missing_phone' || code === 'missing_template')?.code;
      const cardVersion = card.cardVersion + 1;
      const result: CompletionResolveResult = cardId === id(6)
        ? { outcome: 'failed', cardStatus: 'failed', reason: 'TARGET_CHANGED', cardVersion }
        : { outcome: 'resolved', cardStatus: 'resolved', cardVersion, appointmentStatus: 'completed',
          deduction: { ...applied, prepaidBalance: null, remainingSessions: null },
          message: reason ? { status: 'needs_input', reason, followUpCardId: id(99) } : { status: 'queued' } };
      pending.delete(cardId);
      replays.set(key, result);
      return result;
    },
  };
}
