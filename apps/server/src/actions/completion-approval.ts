import type {
  CompletionConflict, CompletionDeduction, CompletionExpectedDeduction, CompletionPreviewRequest, CompletionResolveRequest,
  CompletionResolveResult, CompletionWalletOverride,
} from '@bv/contracts';
import type { PoolClient } from 'pg';
import { invalid, UUID } from '../customers/customer.service';
import { ApiError } from '../common/api-error';

const PREVIEW_FIELDS = ['cardVersion', 'customerVersion', 'customerName', 'customerPhone', 'walletOverride'];
const RESOLVE_FIELDS = [...PREVIEW_FIELDS, 'action', 'completionStep', 'expectedDeduction'];

export function readCompletionPreviewRequest(input: unknown): CompletionPreviewRequest {
  const body = readObject(input, '');
  requireOnlyFields(body, PREVIEW_FIELDS, '');
  return readPreviewFields(body);
}

export function readCompletionResolveRequest(input: unknown): CompletionResolveRequest {
  const body = readObject(input, '');
  requireOnlyFields(body, RESOLVE_FIELDS, '');
  const preview = readPreviewFields(body);
  const { action, completionStep, expectedDeduction } = body;
  if (action !== 'approve') invalidValue('action', action);
  if (completionStep !== 'all') invalidValue('completionStep', completionStep);
  return { ...preview, action, completionStep,
    ...(expectedDeduction !== undefined && { expectedDeduction: readExpectedDeduction(expectedDeduction) }) };
}

function readPreviewFields(body: Record<string, unknown>): CompletionPreviewRequest {
  const cardVersion = readInteger(body.cardVersion, 'cardVersion', 1);
  const customerVersion = readInteger(body.customerVersion, 'customerVersion', 1);
  const { customerName, customerPhone, walletOverride } = body;
  if (customerName !== undefined && typeof customerName !== 'string') fail('customerName', 'INVALID_TYPE');
  if (customerPhone !== undefined && customerPhone !== null && typeof customerPhone !== 'string') {
    fail('customerPhone', 'INVALID_TYPE');
  }
  return {
    cardVersion, customerVersion,
    ...(customerName !== undefined && { customerName }),
    ...(customerPhone !== undefined && { customerPhone }),
    ...(walletOverride !== undefined && { walletOverride: readWalletOverride(walletOverride) }),
  };
}

/** 매장 쓰기 잠금 안에서 재계산한 차감안을 받아 지갑을 변경하기 전에 확인한다. */
export function assertAutomaticDeductionConfirmed(
  request: Pick<CompletionResolveRequest, 'walletOverride' | 'expectedDeduction'>,
  originalDeduction: CompletionDeduction,
  latestDeduction: CompletionDeduction,
): void {
  // 원장이 직접 선택한 차감안의 유효성은 최신 지갑으로 별도 검사한다.
  if (request.walletOverride) return;
  const expected = request.expectedDeduction ?? originalDeduction;
  if (expected.instrument !== latestDeduction.instrument
    || (expected.instrument === 'pass' && (!expected.passId || expected.passId.toLowerCase() !== latestDeduction.passId?.toLowerCase()))) {
    throw previewRequired('INSTRUMENT_CHANGED');
  }
  if (expected.quantity !== latestDeduction.quantity) throw previewRequired('AMOUNT_CHANGED');
}

type Resolved = Extract<CompletionResolveResult, { outcome: 'resolved' }>;
type AppliedDeduction = Resolved['deduction'];
type SmsNeedsInput = { outcome: 'needs_input'; reason: 'missing_phone' | 'invalid_phone' | 'missing_template' | 'invalid_template'; templateCode?: string };
export type PostVisitResult = SmsNeedsInput | { outcome: 'queued' | 'already_queued'; messageId?: string } | { outcome: 'skipped'; reason: string };

interface ApprovalOperations {
  applyCustomerChanges(client: PoolClient, request: CompletionResolveRequest): Promise<
    { outcome: 'applied' } | { outcome: 'merge_required'; choiceCardId: string }
  >;
  completeAndDebit(client: PoolClient, deduction: CompletionDeduction): Promise<{ cardVersion: number; deduction: AppliedDeduction }>;
  queuePostVisit(client: PoolClient, deduction: AppliedDeduction): Promise<PostVisitResult>;
  createSmsFollowUp(client: PoolClient, issue: SmsNeedsInput, deduction: AppliedDeduction): Promise<string>;
}

/** 호출자가 같은 매장 트랜잭션에서 대상·버전을 확인하고 최신 차감안(원장 지정 포함)을 검증한 뒤 호출한다. */
export async function finishCompletionApproval(
  client: PoolClient,
  request: CompletionResolveRequest,
  originalDeduction: CompletionDeduction,
  latestDeduction: CompletionDeduction,
  operations: ApprovalOperations,
): Promise<Resolved | Extract<CompletionResolveResult, { outcome: 'needs_input' }>> {
  assertAutomaticDeductionConfirmed(request, originalDeduction, latestDeduction);
  const customer = await operations.applyCustomerChanges(client, request);
  if (customer.outcome === 'merge_required') {
    return {
      outcome: 'needs_input', cardStatus: 'pending', cardVersion: request.cardVersion,
      choiceCard: { id: customer.choiceCardId, kind: 'choice', category: 'merge_customers' },
    };
  }

  const { cardVersion, deduction } = await operations.completeAndDebit(client, latestDeduction);
  const sms = await operations.queuePostVisit(client, deduction);
  const message: Resolved['message'] = { status: sms.outcome };
  if ('reason' in sms) message.reason = sms.reason;
  if (sms.outcome === 'needs_input') {
    message.followUpCardId = await operations.createSmsFollowUp(client, sms, deduction);
  }
  return { outcome: 'resolved', cardStatus: 'resolved', appointmentStatus: 'completed', cardVersion, deduction, message };
}

type PreviewRequired = Extract<CompletionConflict, { code: 'COMPLETION_PREVIEW_REQUIRED' }>;

export function previewRequired(reason: PreviewRequired['details']['reason']): ApiError<PreviewRequired['code']> {
  return new ApiError(409, 'COMPLETION_PREVIEW_REQUIRED', '새 차감안을 미리 보고 다시 확인해 주세요.', { reason });
}

function readExpectedDeduction(input: unknown): CompletionExpectedDeduction {
  const field = 'expectedDeduction';
  const body = readObject(input, field);
  const instrument = readInstrument(body.instrument, field);
  requireOnlyFields(body, instrument === 'pass' ? ['instrument', 'quantity', 'passId'] : ['instrument', 'quantity'], field);
  if (instrument === 'skipped') {
    if (body.quantity !== 0) invalidValue(field + '.quantity', body.quantity);
    return { instrument, quantity: 0 };
  }
  const quantity = readInteger(body.quantity, field + '.quantity', 1);
  if (instrument === 'pass') return { instrument, quantity, passId: readPassId(body.passId, field) };
  return { instrument, quantity };
}

function readWalletOverride(input: unknown): CompletionWalletOverride {
  const field = 'walletOverride';
  const body = readObject(input, field);
  const instrument = readInstrument(body.instrument, field);
  switch (instrument) {
    case 'pass':
      requireOnlyFields(body, ['instrument', 'passId', 'sessions'], field);
      return { instrument, passId: readPassId(body.passId, field), sessions: readInteger(body.sessions, field + '.sessions', 0) };
    case 'prepaid':
      requireOnlyFields(body, ['instrument', 'amount'], field);
      return { instrument, amount: readInteger(body.amount, field + '.amount', 0) };
    case 'skipped':
      requireOnlyFields(body, ['instrument'], field);
      return { instrument };
  }
}

function readObject(input: unknown, field: string): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail(field, 'INVALID_SHAPE');
  return input as Record<string, unknown>;
}

function requireOnlyFields(body: Record<string, unknown>, allowed: readonly string[], field: string): void {
  if (Object.keys(body).some((key) => !allowed.includes(key))) fail(field, 'UNKNOWN_FIELD');
}

function readInstrument(input: unknown, field: string): CompletionDeduction['instrument'] {
  if (input === 'pass' || input === 'prepaid' || input === 'skipped') return input;
  return invalidValue(field + '.instrument', input);
}

function readPassId(input: unknown, field: string): string {
  if (input === undefined) fail(field + '.passId', 'REQUIRED');
  if (typeof input !== 'string' || input.length !== 36 || !UUID.test(input)) fail(field + '.passId', 'INVALID_ID');
  return input.toLowerCase();
}

function readInteger(input: unknown, field: string, minimum: number): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < minimum) invalidValue(field, input);
  return input;
}

function invalidValue(field: string, input: unknown): never {
  return fail(field, input === undefined ? 'REQUIRED' : 'INVALID_VALUE');
}

function fail(field: string, code: string): never {
  throw invalid([{ field, code }]);
}
