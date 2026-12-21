import type { CompletionAction, CompletionPlan, CompletionPreviewRequest, CompletionResolveResult, FollowUpAction } from '@bv/contracts';
import type { HomeCard } from '@/features/cards/api';
import { HttpError } from '@/lib/http';
import { deductionText, expectedDeduction, type ActionsApi } from './api';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pass = { instrument: 'pass', passId: id(80), rank: 1, quantity: 1 } as const;
const prepaid = { instrument: 'prepaid', rank: 2, quantity: 30_000 } as const;
const skipped = { instrument: 'skipped', rank: 3, quantity: 0 } as const;
const cases: [number, number, string | null, CompletionPlan, CompletionAction['warnings']][] = [
  [2, 100, '수분 관리', prepaid, [{ code: 'INSUFFICIENT_BALANCE', projectedBalance: -10_000 }]],
  [1, 100, '윤곽 관리', pass, [{ code: 'MENU_MISMATCH' }]],
  [3, 100, '진정 관리', { ...skipped, rank: 1, needsChoice: true }, []],
  [4, 100, '보습 관리', skipped, [{ code: 'missing_phone' }]],
  [5, 100, '탄력 관리', skipped, [{ code: 'missing_template' }]],
  [6, 90, null, skipped, []], // 메뉴가 지워진 예약
];
const cards: CompletionAction[] = cases.map(([n, priorityRank, menuName, deduction, warnings]) => ({
  id: id(n), appointmentId: id(n + 10), customerId: id(n + 20), kind: 'completion_cycle', status: 'pending',
  cardVersion: 1, customerVersion: 1, priorityRank, customerName: `고객${' ABCDEF'[n]}`,
  appointmentStartAt: `2026-12-01T${String(n + 4).padStart(2, '0')}:00:00Z`, menuName, deduction, warnings,
}));

// S6-12 보완 카드(합성): 번호 없음 [빈칸 채우기] · 번호 변경 [다시 보내기] · 병합 선택.
const followUp = (n: number, category: FollowUpAction['category'], extra: Partial<FollowUpAction> = {}): FollowUpAction => ({
  id: id(n), kind: category === 'merge_customers' ? 'choice' : 'sms_follow_up', category, status: 'pending',
  appointmentId: id(n + 10), customerId: id(n + 20), sourceCardId: id(n + 30), cardVersion: 1, customerVersion: 1, priorityRank: 100,
  appointmentStartAt: `2026-12-01T0${n - 40}:30:00Z`, customerName: `고객${' GHI'[n - 40]}`, customerPhone: null, menuName: '윤곽 관리',
  ...extra,
});
const followUps: FollowUpAction[] = [
  followUp(41, 'missing_phone', { confirmedDeduction: { kind: 'amount', amount: 30_000, walletBalance: 20_000 } }),
  followUp(42, 'phone_changed', { customerPhone: '01000000042', messagePreview: '고객H님, 오늘 윤곽 관리 고맙습니다.' }),
  followUp(43, 'merge_customers', { conflictingCustomer: { id: id(97), name: '고객J', phone: '01000000043', active: true } }),
];

// 고객D는 번호가 없는 고객(합성 데이터).
const phoneOf = (cardId: string) => cardId === id(4) ? null : '010-0000-0000';

/** homeCards: 가짜 예약·문의 카드(설계 20) — 목록 맨 앞에 붙인다. */
export function createMockActions(homeCards: () => HomeCard[] = () => []): ActionsApi {
  const pending = new Map(cards.map((card) => [card.id, card]));
  const pendingFollowUps = new Map(followUps.map((card) => [card.id, card]));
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
    const phone = request.customerPhone === undefined ? phoneOf(cardId) : request.customerPhone;
    const warnings = override ? [] : card.warnings.filter(({ code }) => code !== 'missing_phone');
    // 서버처럼: 원장이 고른 횟수권은 잔여(가짜 6회)보다 많이 차감해도 경고와 함께 허용한다.
    if (override?.instrument === 'pass' && override.sessions > 6) {
      warnings.push({ code: 'INSUFFICIENT_BALANCE', projectedBalance: 6 - override.sessions });
    }
    if (!phone) warnings.push({ code: 'missing_phone' });
    if (cardId === id(5) && !warnings.some(({ code }) => code === 'missing_template')) warnings.push({ code: 'missing_template' });
    const valid = cardId !== id(5) && !deduction.needsChoice;
    const renderedPreview = valid ? `${request.customerName ?? card.customerName}님, 오늘 받으신 ${card.menuName ?? '관리'} 안내예요.\n${deductionText(deduction)}이 반영될 예정이에요.` : '';
    const byteLength = Array.from(renderedPreview).reduce((total, char) => total + (char.charCodeAt(0) > 127 ? 2 : 1), 0);
    const templateSlot = deduction.instrument === 'pass' ? 'post_session' : deduction.instrument === 'prepaid' ? 'post_amount' : 'post_general';
    return { renderedPreview, byteLength, messageType: valid ? byteLength > 90 ? 'LMS' : 'SMS' : null, valid, deduction,
      templateSlot, templateId: valid ? id(90) : null, missingVariables: [], warnings,
      cardVersion: card.cardVersion, customerVersion: card.customerVersion };
  };
  return {
    list: async () => ({ items: [...homeCards(), ...[...pending.values(), ...pendingFollowUps.values()].sort((a, b) => b.priorityRank - a.priorityRank
      || a.appointmentStartAt.localeCompare(b.appointmentStartAt) || a.id.localeCompare(b.id))], nextCursor: null }),
    preview,
    async mergeTargetVersion(card) {
      if (!card.conflictingCustomer) throw new HttpError(404, 'NOT_FOUND');
      return 1;
    },
    async mergeCustomers(card) {
      if (!pendingFollowUps.delete(card.id)) throw new HttpError(409, 'INVALID_TRANSITION');
    },
    async fillIn(cardId, request, key) {
      const replay = replays.get(key);
      if (replay) return replay;
      const card = pendingFollowUps.get(cardId);
      if (!card || card.kind !== 'sms_follow_up' || card.cardVersion !== request.cardVersion) throw new HttpError(409, 'VERSION_CONFLICT');
      const phone = request.customerPhone?.replaceAll('-', '') ?? card.customerPhone;
      if (phone === '01000000009') throw new HttpError(409, 'PHONE_IN_USE');
      const result: CompletionResolveResult = !phone
        ? { outcome: 'follow_up', cardStatus: 'pending', cardVersion: card.cardVersion, message: { status: 'needs_input', reason: 'missing_phone' } }
        : { outcome: 'follow_up', cardStatus: 'resolved', cardVersion: card.cardVersion + 1, message: { status: 'queued' } };
      if (result.cardStatus === 'resolved') pendingFollowUps.delete(cardId);
      replays.set(key, result);
      return result;
    },
    async dismiss(cardId, cardVersion) {
      const card = pending.get(cardId);
      if (!card || card.cardVersion !== cardVersion) throw new HttpError(409, 'VERSION_CONFLICT');
      pending.delete(cardId);
    },
    phone: async (card) => phoneOf(card.id),
    wallet: async () => ({ prepaidBalance: 20_000, passes: [
      { id: pass.passId, name: '윤곽 관리 10회권', remainingSessions: 6, menuId: null, menuName: null, isPrimary: true, version: 1 },
    ] }),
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
          // 가짜 지갑(위 wallet) 기준 남은 값 — 실제 서버는 차감 거래의 balanceAfter를 싣는다.
          deduction: { ...applied, prepaidBalance: applied.instrument === 'prepaid' ? 20_000 - applied.quantity : null,
            remainingSessions: applied.instrument === 'pass' ? 6 - applied.quantity : null },
          message: reason ? { status: 'needs_input', reason, followUpCardId: id(99) } : { status: 'queued' } };
      pending.delete(cardId);
      replays.set(key, result);
      return result;
    },
  };
}
