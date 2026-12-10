import type { CompletionDeduction, CompletionResolveRequest, CompletionResolveResult, CompletionWalletOverride } from '@bv/contracts';
import { validateCustomerPatch } from '@bv/customers';
import { matchCompletion, type CompletionPass, type WalletOverride } from '@bv/scheduling/completion';
import type { PoolClient } from 'pg';
import { AppointmentM1Service, versionConflict } from '../appointments-m1/appointment-m1.service';
import { latestTraceEvent, recordActionLog } from '../common/action-log';
import { ApiError } from '../common/api-error';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { lockShopWrites } from '../common/shop-lock';
import { CustomerService, invalid, UUID } from '../customers/customer.service';
import type { DatabaseService } from '../database.service';
import { WalletService, type WalletItem } from '../wallet/wallet.service';
import { isFillInRequest, readFillInRequest, resolveFollowUp } from './completion-follow-up';
import { finishCompletionApproval, previewRequired, readCompletionResolveRequest, type PostVisitResult } from './completion-approval';

type ConfirmedDeduction =
  | { kind: 'none' }
  | { kind: 'amount'; amount: number; walletBalance: number }
  | { kind: 'sessions'; sessions: number; remainingSessions: number; passName: string; walletBalance: number };

export interface CompletionApprovalHooks {
  queuePostVisit(client: PoolClient, shopId: string, input: {
    appointmentId: string; cardId: string; deduction: ConfirmedDeduction;
  }): Promise<PostVisitResult>;
  cancelPreVisit?(client: PoolClient, shopId: string, appointmentId: string): Promise<void>;
}

interface Card {
  id: string;
  appointment_id: string;
  customer_id: string;
  cycle_seq: number;
  status: string;
  version: number;
  initial_deduction: CompletionDeduction | null;
}

interface Pass extends CompletionPass { name: string }

export class CompletionResolveService {
  constructor(
    private readonly appointments: AppointmentM1Service,
    private readonly customers: CustomerService,
    private readonly wallet: WalletService,
    private readonly hooks: CompletionApprovalHooks,
  ) {}

  resolve(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest, response: WriteResponse) {
    return idempotentWrite(database, shopId, request, response, 200, (client) => isFillInRequest(request.body)
      ? resolveFollowUp(client, shopId, cardId, readFillInRequest(request.body), { customers: this.customers, queuePostVisit: this.hooks.queuePostVisit })
      : this.approve(client, shopId, cardId, readCompletionResolveRequest(request.body)));
  }

  async approve(client: PoolClient, shopId: string, cardId: string, request: CompletionResolveRequest): Promise<CompletionResolveResult> {
    if (!UUID.test(cardId) || cardId.length !== 36) throw cardNotFound();
    await lockShopWrites(client, shopId);
    const { rows: [card] } = await client.query<Card>(`
      SELECT id, appointment_id, customer_id, cycle_seq, status, version, initial_deduction
      FROM crm.action_cards WHERE shop_id = $1 AND id = $2 AND kind = 'completion_cycle' FOR UPDATE`, [shopId, cardId]);
    if (!card) throw cardNotFound();
    if (card.version !== request.cardVersion) throw versionConflict(card.version);
    if (card.status !== 'pending') throw invalidTransition();
    const { rows: [customer] } = await client.query<{ version: number }>(
      'SELECT version FROM crm.customer WHERE shop_id = $1 AND id = $2 FOR UPDATE', [shopId, card.customer_id]);
    if (!customer || customer.version !== request.customerVersion) throw versionConflict(customer?.version ?? request.customerVersion);

    const passes = await readPasses(client, shopId, card.customer_id);
    // 메모 수정은 카드 대상에 영향을 주지 않는다. 담당자 변경은 예약 서비스가 대기 카드를 해제한다.
    const { rows: [appointment] } = await client.query<{ version: number; menuId: string | null; matches: boolean }>(`
      SELECT a.version, a.menu_id AS "menuId",
        (a.status = 'scheduled' AND a.customer_id = c.customer_id AND a.cycle_seq = c.cycle_seq
          AND a.start_at = c.appointment_start_at
          AND a.duration_min = c.appointment_duration_min AND a.menu_id IS NOT DISTINCT FROM c.appointment_menu_id) AS matches
      FROM crm.appointment_m1 a JOIN crm.action_cards c ON c.shop_id = a.shop_id AND c.appointment_id = a.id
      WHERE a.shop_id = $1 AND c.id = $2 FOR UPDATE OF a`, [shopId, card.id]);
    if (!appointment?.matches) {
      const cardVersion = await settleCard(client, shopId, card.id, 'failed');
      await recordApproval(client, shopId, card.id, 'target_changed');
      return { outcome: 'failed', reason: 'TARGET_CHANGED', cardStatus: 'failed', cardVersion };
    }

    const prepaidBalance = await this.wallet.balance(client, shopId, card.customer_id, { unitType: 'amount' });
    const { rows: [menu] } = await client.query<{ default_price: number | null }>(
      'SELECT default_price FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, appointment.menuId]);
    const latest = matchCompletion({
      menu: { menuId: appointment.menuId, defaultPrice: menu?.default_price ?? null },
      passes, prepaidBalance, walletOverride: toWalletOverride(request.walletOverride),
    });
    if (latest.needsChoice) {
      // 원장이 보낸 지정 차감이 최신 지갑에서 쓸 수 없으면 입력 오류다.
      if (request.walletOverride) throw invalid([{ field: 'walletOverride', code: 'INVALID_VALUE' }]);
      // 자동 차감 수단이 선택 필요로 바뀌었으면 아무것도 쓰지 않고 다시 미리 보게 한다.
      throw previewRequired('INSTRUMENT_CHANGED');
    }
    const original = card.initial_deduction ?? request.expectedDeduction;
    // 시스템 승격은 최초 차감안을 반드시 저장한다(018 정책). 없으면 500 대신 다시 조회를 요구한다.
    if (!original && !request.walletOverride) throw invalidTransition();
    const rawDeduction = { instrument: latest.instrument, quantity: latest.quantity, ...(latest.passId && { passId: latest.passId }) };
    const passName = passes.find((pass) => pass.id === latest.passId)?.name;

    const result = await finishCompletionApproval(client, request, original ?? rawDeduction, rawDeduction, {
      applyCustomerChanges: (tx, body) => this.applyCustomerChanges(tx, shopId, card, body),
      completeAndDebit: async (tx, plan) => {
        const cardVersion = await settleCard(tx, shopId, card.id, 'resolved');
        await this.appointments.setStatus(tx, shopId, card.appointment_id, { version: appointment.version, status: 'completed' });
        let balance = null;
        if (plan.instrument !== 'skipped') {
          const item: WalletItem = plan.instrument === 'pass' ? { unitType: 'sessions', passId: plan.passId! } : { unitType: 'amount' };
          const entry = await this.wallet.deductForCompletion(tx, shopId, {
            customerId: card.customer_id, appointmentId: card.appointment_id, cycleSeq: card.cycle_seq, item, value: plan.quantity,
          });
          balance = entry.balanceAfter;
        }
        return { cardVersion, deduction: { ...plan,
          prepaidBalance: plan.instrument === 'prepaid' ? balance : null,
          remainingSessions: plan.instrument === 'pass' ? balance : null } };
      },
      queuePostVisit: async (tx, applied) => {
        await this.hooks.cancelPreVisit?.(tx, shopId, card.appointment_id);
        return this.hooks.queuePostVisit(tx, shopId, {
          appointmentId: card.appointment_id, cardId: card.id, deduction: confirmed(applied, passName, prepaidBalance),
        });
      },
      createSmsFollowUp: (tx, issue, applied) => saveFollowUp(tx, shopId, card, appointment.version, {
        kind: 'sms_follow_up', reason: issue.reason, deduction: confirmed(applied, passName, prepaidBalance),
      }),
    });
    if (result.outcome === 'resolved') {
      const cause = await recordApproval(client, shopId, card.id, 'approved');
      // M7-R4·R14: 문자를 건너뛰거나 보완이 필요하면 그 이유도 기록에 남긴다.
      await recordActionLog(client, shopId, card.id, {
        eventType: 'post_visit_queue', resultCode: result.message.status,
      }, cause, result.message.reason);
    }
    return result;
  }

  private async applyCustomerChanges(client: PoolClient, shopId: string, card: Card, request: CompletionResolveRequest) {
    const { customerName: name, customerPhone: phone, customerVersion: version } = request;
    if (name === undefined && phone === undefined) return { outcome: 'applied' } as const;
    const patch = validateCustomerPatch({ name, phone });
    if (!patch.ok) throw invalid(patch.errors);
    if (patch.value.phone) {
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM crm.customer WHERE shop_id = $1 AND phone = $2 AND id <> $3 LIMIT 2', [shopId, patch.value.phone, card.customer_id]);
      if (rows.length > 1) throw invalidTransition();
      if (rows[0]) {
        const choiceCardId = await saveFollowUp(client, shopId, card, null, {
          kind: 'choice', reason: 'merge_customers', conflictingCustomerId: rows[0].id,
        });
        return { outcome: 'merge_required', choiceCardId } as const;
      }
    }
    await this.customers.update(client, shopId, card.customer_id, {
      version, ...(name !== undefined && { name }), ...(phone !== undefined && { phone }),
    });
    return { outcome: 'applied' } as const;
  }
}

async function readPasses(client: PoolClient, shopId: string, customerId: string): Promise<Pass[]> {
  const { rows } = await client.query<Omit<Pass, 'remainingSessions'> & { remaining: string }>(`
    SELECT p.id, p.name, p.menu_id AS "menuId", p.is_primary AS "isPrimary", p.is_active AS "isActive", p.created_at AS "issuedAt",
      (SELECT coalesce(sum(e.signed_delta), 0)::bigint FROM crm.wallet_entry e
       WHERE e.shop_id = p.shop_id AND e.customer_id = p.customer_id AND e.pass_id = p.id AND e.deleted_at IS NULL) AS remaining
    FROM crm.customer_pass p WHERE p.shop_id = $1 AND p.customer_id = $2
    ORDER BY p.created_at, p.id FOR UPDATE OF p`, [shopId, customerId]);
  return rows.map(({ remaining, ...pass }) => ({ ...pass, remainingSessions: Number(remaining) }));
}

function toWalletOverride(override?: CompletionWalletOverride): WalletOverride | undefined {
  if (override?.instrument === 'pass') return { instrument: 'pass', passId: override.passId, quantity: override.sessions };
  if (override?.instrument === 'prepaid') return { instrument: 'prepaid', quantity: override.amount };
  return override;
}

function confirmed(
  applied: Extract<CompletionResolveResult, { outcome: 'resolved' }>['deduction'], passName: string | undefined, prepaidBalance: number,
): ConfirmedDeduction {
  if (applied.instrument === 'prepaid') return { kind: 'amount', amount: applied.quantity, walletBalance: applied.prepaidBalance! };
  if (applied.instrument === 'pass') {
    return { kind: 'sessions', sessions: applied.quantity, remainingSessions: applied.remainingSessions!, passName: passName!, walletBalance: prepaidBalance };
  }
  return { kind: 'none' };
}

async function settleCard(client: PoolClient, shopId: string, id: string, status: 'failed' | 'resolved'): Promise<number> {
  const { rows: [updated] } = await client.query<{ version: number }>(`
    UPDATE crm.action_cards SET status = $3, resolved_at = clock_timestamp(), failure_reason = $4
    WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, id, status, status === 'failed' ? 'target_changed' : null]);
  if (!updated) throw invalidTransition();
  return updated.version;
}

type FollowUp =
  | { kind: 'sms_follow_up'; reason: string; deduction: ConfirmedDeduction }
  | { kind: 'choice'; reason: 'merge_customers'; conflictingCustomerId: string };

async function saveFollowUp(client: PoolClient, shopId: string, card: Card, appointmentVersion: number | null, followUp: FollowUp): Promise<string> {
  const conflictingCustomerId = followUp.kind === 'choice' ? followUp.conflictingCustomerId : null;
  const { rows: [created] } = await client.query<{ id: string }>(`
    INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at,
      source_action_card_id, follow_up_reason, confirmed_deduction, conflicting_customer_id)
    SELECT shop_id, customer_id, appointment_id, coalesce($3, appointment_version), cycle_seq, $4, clock_timestamp(),
      id, $5, $6, $7 FROM crm.action_cards WHERE shop_id = $1 AND id = $2
    ON CONFLICT DO NOTHING RETURNING id`, [
    shopId, card.id, appointmentVersion, followUp.kind, followUp.reason, followUp.kind === 'sms_follow_up' ? followUp.deduction : null,
    conflictingCustomerId,
  ]);
  if (created) return created.id;
  const { rows: [existing] } = await client.query<{ id: string; conflicting_customer_id: string | null }>(`
    SELECT id, conflicting_customer_id FROM crm.action_cards WHERE shop_id = $1 AND source_action_card_id = $2 AND kind = $3
      AND (kind = 'choice' OR status = 'pending') ORDER BY created_at DESC LIMIT 1`,
  [shopId, card.id, followUp.kind]);
  if (!existing || existing.conflicting_customer_id !== conflictingCustomerId) throw invalidTransition();
  return existing.id;
}

async function recordApproval(client: PoolClient, shopId: string, cardId: string, result: 'approved' | 'target_changed') {
  const cause = await latestTraceEvent(client, shopId, cardId, ['completion_promotion']);
  return recordActionLog(client, shopId, cardId, { eventType: 'completion_approval', resultCode: result }, cause);
}

function cardNotFound() { return new ApiError(404, 'NOT_FOUND', '완료 카드를 찾을 수 없습니다.'); }
function invalidTransition() { return new ApiError(409, 'INVALID_TRANSITION', '현재 상태에서는 승인할 수 없습니다.'); }
