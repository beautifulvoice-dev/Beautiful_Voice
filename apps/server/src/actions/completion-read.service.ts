import type {
  ActionCard, CompletionAction, ConfirmedDeduction, FollowUpAction, FollowUpCategory, CompletionActionWarning, CompletionDeduction, CompletionPlan,
  CancelSmsCard, CompletionPreview, CompletionWalletOverride, CustomerLinkCard, DismissedCompletionPage, HomeCard, PendingActionPage,
} from '@bv/contracts';
import { normalizePhone, validateCustomerPatch } from '@bv/customers';
import { matchCompletion, type CompletionPass, type WalletOverride } from '@bv/scheduling/completion';
import type { PoolClient } from 'pg';
import { versionConflict } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { decodeCursor, parseLimit, toPage } from '../common/pagination';
import { invalid, UUID } from '../customers/customer.service';
import { renderSmsTemplate } from '@bv/sms';
import { WalletService } from '../wallet/wallet.service';
import { readCompletionPreviewRequest } from './completion-approval';
import { listDismissedCompletions } from './completion-dismiss.service';
import { listHomeCards } from './home-cards';

type ListQuery = Record<string, string | string[] | undefined>;
type ListRow = Omit<CompletionAction, 'kind' | 'status' | 'deduction' | 'warnings'> & {
  kind: ActionCard['kind'];
  initialDeduction: CompletionDeduction | null;
  category: FollowUpCategory | null;
  customerPhone: string | null;
  sourceCardId: string | null;
  confirmedDeduction: ConfirmedDeduction | null;
  conflictingCustomer: FollowUpAction['conflictingCustomer'] | null;
  messagePreview: string | null;
};

const originalRank = { pass: 1, prepaid: 2, skipped: 3 } as const;
const wallet = new WalletService();

export async function listCompletionActions(
  client: PoolClient, shopId: string, query: ListQuery,
): Promise<PendingActionPage | DismissedCompletionPage> {
  if (Object.keys(query).some((key) => !['status', 'cursor', 'limit'].includes(key))
    || (query.status !== undefined && query.status !== 'pending' && query.status !== 'dismissed')) {
    throw new ApiError(400, 'BAD_REQUEST', '완료 카드 목록 필터를 확인해 주세요.');
  }
  if (query.status === 'dismissed') return listDismissedCompletions(client, shopId, query);
  const limit = parseLimit(query.limit);
  const cursor = readListCursor(query.cursor);
  // S6-12: 보완 카드([빈칸 채우기]·병합 선택)는 예약 스냅샷이 없어 지금 예약 시각으로 정렬한다.
  // 병합 선택 카드는 원래 완료 카드가 아직 대기일 때만 보인다(다른 번호로 승인했으면 쓸모가 없다).
  const { rows } = await client.query<ListRow>(`
    SELECT * FROM (
      SELECT c.id, c.kind, c.appointment_id AS "appointmentId", c.customer_id AS "customerId", c.version AS "cardVersion",
        u.version AS "customerVersion", c.priority_rank AS "priorityRank", u.name AS "customerName", u.phone AS "customerPhone",
        a.menu_name_snapshot AS "menuName", coalesce(c.appointment_start_at, a.start_at) AS "sortAt",
        to_char(coalesce(c.appointment_start_at, a.start_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "appointmentStartAt",
        c.initial_deduction AS "initialDeduction", c.follow_up_reason AS category, c.source_action_card_id AS "sourceCardId",
        c.confirmed_deduction AS "confirmedDeduction",
        (SELECT m.rendered_body FROM crm.sms_messages m WHERE m.shop_id = c.shop_id AND m.id = c.source_sms_id) AS "messagePreview",
        CASE WHEN cc.id IS NOT NULL THEN jsonb_build_object('id', cc.id, 'name', cc.name, 'phone', cc.phone, 'active', cc.active) END
          AS "conflictingCustomer"
      FROM crm.action_cards c
      JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
      JOIN crm.appointment a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
      LEFT JOIN crm.action_cards src ON src.shop_id = c.shop_id AND src.id = c.source_action_card_id
      LEFT JOIN crm.customer cc ON cc.shop_id = c.shop_id AND cc.id = c.conflicting_customer_id
      WHERE c.shop_id = $1 AND c.status = 'pending'
        AND (c.kind IN ('completion_cycle', 'sms_follow_up') OR (c.kind = 'choice' AND src.status = 'pending'))
    ) card
    WHERE $2::integer IS NULL OR "priorityRank" < $2 OR ("priorityRank" = $2 AND ("sortAt", id) > ($3::timestamptz, $4::uuid))
    ORDER BY "priorityRank" DESC, "sortAt" ASC, id ASC LIMIT $5`,
  [shopId, cursor?.rank ?? null, cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  // S05: 완료 계열 카드(순위 1 이상)를 다 내린 뒤 예약·문의 카드(순위 0)를 생긴 순서로 잇는다. 커서 순위 0 = 예약·문의 카드 안의 위치.
  const completion = rows.map((row) => ({ card: toActionCard(row) as ActionCard | HomeCard | CustomerLinkCard | CancelSmsCard, v: `${row.priorityRank}|${row.appointmentStartAt}` }));
  if (completion.length <= limit) {
    const after = cursor?.rank === 0 ? { at: cursor.at, id: cursor.id } : null;
    for (const { createdAt, ...card } of await listHomeCards(client, shopId, after, limit + 1 - completion.length)) {
      completion.push({ card, v: `0|${createdAt}` });
    }
  }
  const page = toPage(completion, limit, ({ card, v }) => ({ v, id: card.id }));
  return { nextCursor: page.nextCursor, items: page.items.map(({ card }) => card) };
}

function toActionCard(row: ListRow & { sortAt?: unknown }): ActionCard {
  const {
    kind, initialDeduction, category, customerPhone, sourceCardId, confirmedDeduction, conflictingCustomer, messagePreview, sortAt, ...card
  } = row;
  void sortAt;
  if (kind !== 'completion_cycle') {
    return {
      ...card, kind, status: 'pending', category: category!, customerPhone, sourceCardId: sourceCardId!,
      ...(confirmedDeduction && { confirmedDeduction }), ...(conflictingCustomer && { conflictingCustomer }),
      ...(messagePreview && { messagePreview }),
    };
  }
  if (!initialDeduction) throw new ApiError(409, 'INVALID_TRANSITION', '완료 카드를 새로 조회해 주세요.');
  const { instrument, quantity, passId } = initialDeduction;
  const deduction = { instrument, quantity, rank: originalRank[instrument], ...(passId && { passId }) };
  return { ...card, kind, status: 'pending', deduction, warnings: [] };
}

function readListCursor(raw: ListQuery['cursor']) {
  const cursor = decodeCursor(raw);
  if (!cursor) return null;
  const parts = typeof cursor.v === 'string' && /^(-?\d+)\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)$/.exec(cursor.v);
  if (parts && cursor.id.length === 36 && UUID.test(cursor.id)) {
    const [, encodedRank, at] = parts;
    const rank = Number(encodedRank);
    const milliseconds = at.slice(0, -4) + 'Z';
    const date = new Date(milliseconds);
    if (Number.isInteger(rank) && rank >= -2147483648 && rank <= 2147483647 && !at.startsWith('0000-')
      && Number.isFinite(date.getTime()) && date.toISOString() === milliseconds && at.length === 27) {
      return { rank, at, id: cursor.id };
    }
  }
  throw new ApiError(400, 'INVALID_CURSOR', 'cursor is invalid');
}

interface PreviewRow {
  cardVersion: number; customerVersion: number; status: string; matches: boolean; appointmentId: string;
  customerId: string; customerName: string; phone: string | null; active: boolean; optedOut: boolean;
  startAt: Date; menuId: string | null; menuName: string | null; defaultPrice: number | null;
  shopName: string; shopLocation: string; timezone: string; ownerPhone: string | null;
}

export async function previewCompletionAction(
  client: PoolClient, shopId: string, id: string, input: unknown,
): Promise<CompletionPreview> {
  const request = readCompletionPreviewRequest(input);
  if (!UUID.test(id) || id.length !== 36) throw cardNotFound();
  const { rows: [card] } = await client.query<PreviewRow>(`
    SELECT c.version AS "cardVersion", u.version AS "customerVersion", c.status, u.id AS "customerId", u.name AS "customerName",
      c.appointment_id AS "appointmentId",
      u.phone, u.active, u.sms_opt_out AS "optedOut", a.start_at AS "startAt", a.menu_id AS "menuId",
      a.menu_name_snapshot AS "menuName", m.default_price AS "defaultPrice", s.name AS "shopName", s.timezone,
      s.owner_contact_phone AS "ownerPhone",
      concat_ws(' ', nullif(btrim(s.location_text),''), nullif(btrim(s.naver_place_url),'')) AS "shopLocation",
      (a.status = 'scheduled' AND a.customer_id = c.customer_id AND a.cycle_seq = c.cycle_seq
        AND a.start_at = c.appointment_start_at AND a.duration_min = c.appointment_duration_min
        AND a.menu_id IS NOT DISTINCT FROM c.appointment_menu_id) AS matches
    FROM crm.action_cards c
    JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
    JOIN crm.appointment a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
    JOIN crm.shop s ON s.id = c.shop_id
    LEFT JOIN crm.menu m ON m.shop_id = c.shop_id AND m.id = a.menu_id
    WHERE c.shop_id = $1 AND c.id = $2 AND c.kind = 'completion_cycle'`, [shopId, id]);
  if (!card) throw cardNotFound();
  if (card.cardVersion !== request.cardVersion) throw versionConflict(card.cardVersion);
  if (card.customerVersion !== request.customerVersion) throw versionConflict(card.customerVersion);
  if (card.status !== 'pending' || !card.matches) {
    throw new ApiError(409, 'INVALID_TRANSITION', '완료 카드를 새로 조회해 주세요.');
  }
  const patch = validateCustomerPatch({ name: request.customerName, phone: request.customerPhone });
  if (!patch.ok) throw invalid(patch.errors);
  const { passes, prepaidBalance } = await readWallet(client, shopId, card.customerId);
  const { slot: templateSlot, warnings: matchWarnings, ...deduction } = matchCompletion({
    menu: { menuId: card.menuId, defaultPrice: card.defaultPrice }, passes, prepaidBalance,
    walletOverride: toWalletOverride(request.walletOverride),
  });
  const warnings: CompletionActionWarning[] = [...matchWarnings];
  const contact = contactWarning(card, patch.value.phone);
  if (contact) warnings.push({ code: contact });
  // 완료를 되돌린 뒤 다시 연 회차: 앞 회차 차감이 남아 있으면 '중복 차감 주의'(rev.3.1 §5.3-4). 차감은 막지 않는다.
  const { rows: [linked] } = await client.query<{ net: string | null }>(`
    SELECT sum(signed_delta) AS net FROM crm.wallet_entry
     WHERE shop_id = $1 AND appointment_id = $2 AND label IN ('deduct', 'deduct_cancel') AND deleted_at IS NULL`, [shopId, card.appointmentId]);
  if (linked?.net !== null && linked?.net !== undefined && Number(linked.net) < 0) warnings.push({ code: 'DUPLICATE_DEDUCTION' });
  const { rows: [template] } = await client.query<{ id: string; body: string }>(
    `SELECT sms_templates->$2::text->>'id' AS id, sms_templates->$2::text->>'body' AS body
       FROM crm.shop WHERE id = $1 AND sms_templates ? $2::text`, [shopId, templateSlot]);
  const baseline = {
    templateId: template?.id ?? null, templateSlot, deduction,
    cardVersion: card.cardVersion, customerVersion: card.customerVersion,
    warnings, renderedPreview: '', byteLength: 0, messageType: null, valid: false, missingVariables: [] as string[],
  };
  // M7-R14·D-73: 원장 연락 번호가 없으면 문자는 만들지 않고 완료·차감만 진행한다. 이유를 미리 보기에 남긴다.
  if (!card.ownerPhone) {
    warnings.push({ code: 'missing_owner_phone' });
    return baseline;
  }
  if (!template) {
    warnings.push({ code: 'missing_template' });
    return baseline;
  }
  const rendered = renderSmsTemplate(templateSlot, template.body, {
    customerName: patch.value.name ?? card.customerName, shopName: card.shopName, shopLocation: card.shopLocation,
    appointmentStart: card.startAt, timezone: card.timezone, menuName: card.menuName, ...deductionVariables(deduction, passes, prepaidBalance),
    ownerContactPhone: card.ownerPhone,
  });
  if (!rendered.ok) {
    warnings.push({ code: rendered.error.code });
    if (rendered.error.code === 'MISSING_VARIABLE') baseline.missingVariables.push(rendered.error.variable);
    return baseline;
  }
  return {
    ...baseline, renderedPreview: rendered.value.body, byteLength: rendered.value.byteLength,
    messageType: rendered.value.messageType, valid: !deduction.needsChoice,
  };
}

type PreviewPass = CompletionPass & { name: string };

async function readWallet(client: PoolClient, shopId: string, customerId: string) {
  const { rows } = await client.query<Omit<PreviewPass, 'remainingSessions'> & { remaining: string }>(`
    SELECT p.id, p.name, p.menu_id AS "menuId", p.is_primary AS "isPrimary", p.is_active AS "isActive", p.created_at AS "issuedAt",
      coalesce(sum(e.signed_delta),0)::bigint AS remaining
    FROM crm.customer_pass p LEFT JOIN crm.wallet_entry e ON e.shop_id = p.shop_id AND e.customer_id = p.customer_id
      AND e.pass_id = p.id AND e.deleted_at IS NULL
    WHERE p.shop_id = $1 AND p.customer_id = $2 GROUP BY p.id ORDER BY p.created_at, p.id`, [shopId, customerId]);
  return {
    passes: rows.map(({ remaining, ...pass }) => ({ ...pass, remainingSessions: Number(remaining) })),
    prepaidBalance: await wallet.balance(client, shopId, customerId, { unitType: 'amount' }),
  };
}

function deductionVariables(deduction: CompletionPlan, passes: PreviewPass[], prepaidBalance: number) {
  if (deduction.instrument === 'pass') {
    const pass = passes.find(({ id }) => id === deduction.passId)!;
    return { passName: pass.name, deductedSessions: deduction.quantity, remainingSessions: pass.remainingSessions - deduction.quantity, walletBalance: prepaidBalance };
  }
  // 발송 시(post-visit-queue)와 같게: 횟수권을 차감하지 않으면 활성 대표 횟수권의 이름·잔여 횟수를 넘긴다.
  const primary = passes.find(({ isPrimary, isActive }) => isPrimary && isActive);
  const primaryVariables = { passName: primary?.name ?? null, remainingSessions: primary?.remainingSessions ?? null };
  if (deduction.instrument === 'prepaid') {
    return { ...primaryVariables, deductedAmount: deduction.quantity, walletBalance: prepaidBalance - deduction.quantity };
  }
  return { ...primaryVariables, walletBalance: prepaidBalance };
}

function toWalletOverride(override?: CompletionWalletOverride): WalletOverride | undefined {
  if (override?.instrument === 'prepaid') return { instrument: 'prepaid', quantity: override.amount };
  if (override?.instrument === 'pass') return { instrument: 'pass', quantity: override.sessions, passId: override.passId };
  return override;
}

function contactWarning(card: PreviewRow, phone: string | null | undefined) {
  if (card.optedOut) return 'opted_out';
  if (!card.active) return 'inactive_customer';
  const recipient = phone === undefined ? card.phone : phone;
  if (!recipient) return 'missing_phone';
  const result = normalizePhone(recipient);
  if (!result.ok) return 'invalid_phone';
  return result.kind === 'landline' ? 'landline' : undefined;
}

function cardNotFound() { return new ApiError(404, 'NOT_FOUND', '완료 카드를 찾을 수 없습니다.'); }
