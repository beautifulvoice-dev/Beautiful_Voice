import type { BatchSkipReason, CompletionDeduction, ResolveBatchRequest, ResolveBatchResult } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_REPLAYED_HEADER, parseIdempotencyKey, requestFingerprint } from '../common/idempotency';
import { requestTarget, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { lockShopWrites } from '../common/shop-lock';
import { invalid } from '../customers/customer.service';
import type { DatabaseService } from '../database.service';
import { previewCompletionAction } from './completion-read.service';
import type { CompletionResolveService } from './completion-resolve.service';

/*
 * S10 일괄 승인(all_ready). 요청 시각에 후보·순서를 고정하고(048 batch_job kind=completion), 카드마다 따로 커밋한다.
 * 항목 결과는 승인 쓰기와 같은 트랜잭션에 남기므로 응답이 끊겨도 같은 키로 이어서 처리하고, 한 카드를 두 번 승인하지 않는다.
 * 단건 승인 서비스(approve)를 같은 트랜잭션에서 재사용하며, 그 전에 일괄 제외 사유를 판정한다.
 */

const LEASE = "interval '60 seconds'";
type ItemResult = 'queued' | 'completed_without_sms' | BatchSkipReason;
// 문자를 생략해도 승인할 수 있는 연락처 상태(S6 단건과 같음). 나머지 미리 보기 경고 중 발송 정보 누락은 일괄에서 뺀다.
// 번호 없음은 단건처럼 완료·차감하고 사후 문자 대신 연락처 채우기 카드를 남긴다(D-121). 틀린 번호·양식 오류는 그대로 뺀다.
const SMS_OPTIONAL = new Set(['opted_out', 'landline', 'inactive_customer', 'missing_phone', 'missing_owner_phone']);
const SMS_MISSING = new Set(['invalid_phone', 'missing_template', 'MISSING_VARIABLE', 'INVALID_TEMPLATE']);

interface Item {
  cardId: string; cardVersion: number; status: string; currentVersion: number; customerVersion: number;
  inProgress: boolean; initialDeduction: CompletionDeduction | null;
}

export class CompletionBatchService {
  constructor(private readonly resolver: CompletionResolveService) {}

  async resolveBatch(database: DatabaseService, shopId: string, request: WriteRequest, response: WriteResponse): Promise<ResolveBatchResult> {
    const key = parseIdempotencyKey(request.headers[IDEMPOTENCY_KEY_HEADER]);
    if (key === null) throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    const body = readBatchRequest(request.body);
    const fingerprint = requestFingerprint(request.method, requestTarget(request.originalUrl ?? request.url), request.body ?? null);

    const claim = await database.withShop(shopId, (client) => this.claim(client, shopId, key, fingerprint, body));
    if (claim.responseBody) {
      response.status(200);
      response.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
      return claim.responseBody;
    }
    const pending = await database.withShop(shopId, (client) => client.query<{ card_id: string }>(
      'SELECT card_id FROM crm.completion_batch_items WHERE shop_id = $1 AND batch_id = $2 AND result_code IS NULL ORDER BY seq',
      [shopId, claim.batchId]));
    for (const { card_id: cardId } of pending.rows) {
      try {
        await database.withShop(shopId, (client) => this.process(client, shopId, claim.batchId, cardId));
      } catch (error) {
        // 카드 하나의 업무 거절은 사유로 남기고 다음 카드로 간다. 인프라 장애는 결과를 남기지 않고 멈춘다(같은 키로 재개).
        const reason = skipReasonOf(error);
        if (!reason) throw error;
        await database.withShop(shopId, (client) => record(client, shopId, claim.batchId, cardId, reason));
      }
    }
    response.status(200);
    return database.withShop(shopId, async (client) => {
      await lockShopWrites(client, shopId);
      const { rows: [batch] } = await client.query<{ result: ResolveBatchResult | null }>(
        "SELECT result FROM crm.batch_job WHERE shop_id = $1 AND id = $2 AND kind = 'completion'", [shopId, claim.batchId]);
      if (batch?.result) return batch.result;
      const summary = await summarize(client, shopId, claim.batchId);
      await client.query(`UPDATE crm.batch_job SET status = 'done', lease_until = NULL, result = $3::jsonb
        WHERE shop_id = $1 AND id = $2 AND kind = 'completion'`, [shopId, claim.batchId, JSON.stringify(summary)]);
      return summary;
    });
  }

  /** 같은 키의 기록을 찾거나 후보를 고정해 새로 만든다. 처리 중인 다른 요청이 있으면 409. */
  private async claim(client: PoolClient, shopId: string, key: string, fingerprint: string, request: ResolveBatchRequest) {
    await lockShopWrites(client, shopId);
    const { rows: [existing] } = await client.query<{
      id: string; fingerprint: string; response_body: ResolveBatchResult | null; leased: boolean;
    }>(`
      SELECT id, request_fingerprint AS fingerprint, result AS response_body, lease_until > clock_timestamp() AS leased
        FROM crm.batch_job WHERE shop_id = $1 AND kind = 'completion' AND dedupe_key = $2 FOR UPDATE`, [shopId, key]);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used for a different request');
      }
      if (existing.response_body) return { batchId: existing.id, responseBody: existing.response_body };
      if (existing.leased) throw new ApiError(409, 'BATCH_IN_PROGRESS', '일괄 승인을 처리하고 있어요. 잠시 뒤 다시 시도해 주세요.');
      await client.query(`UPDATE crm.batch_job SET lease_until = clock_timestamp() + ${LEASE} WHERE shop_id = $1 AND id = $2`,
        [shopId, existing.id]);
      return { batchId: existing.id };
    }
    const { rows: [batch] } = await client.query<{ id: string }>(`
      INSERT INTO crm.batch_job (shop_id, kind, dedupe_key, request_fingerprint, date_scope, snapshot_at, lease_until)
      VALUES ($1, 'completion', $2, $3, $4, clock_timestamp(), clock_timestamp() + ${LEASE}) RETURNING id`, [shopId, key, fingerprint, request.dateScope]);
    // 후보: 요청 시각에 보이던 대기 완료 카드(치우는 중 제외). 예약 시작 오름차순, 동률은 카드 ID. 날짜는 매장 현지 기준.
    await client.query(`
      INSERT INTO crm.completion_batch_items (shop_id, batch_id, card_id, seq, card_version)
      SELECT c.shop_id, b.id, c.id, row_number() OVER (ORDER BY c.appointment_start_at, c.id), c.version
        FROM crm.batch_job b
        JOIN crm.shop s ON s.id = b.shop_id
        JOIN crm.action_cards c ON c.shop_id = b.shop_id
       WHERE b.shop_id = $1 AND b.id = $2 AND c.kind = 'completion_cycle' AND c.status = 'pending'
         AND c.available_at <= b.snapshot_at AND c.created_at <= b.snapshot_at
         AND (b.date_scope = 'any' OR (c.appointment_start_at AT TIME ZONE coalesce(s.timezone, 'Asia/Seoul'))::date
           = (b.snapshot_at AT TIME ZONE coalesce(s.timezone, 'Asia/Seoul'))::date)`, [shopId, batch!.id]);
    return { batchId: batch!.id };
  }

  private async process(client: PoolClient, shopId: string, batchId: string, cardId: string): Promise<void> {
    await lockShopWrites(client, shopId);
    // 매장 잠금 → 항목 → 카드 순. 다른 요청이 이미 결과를 남겼으면 건너뛴다.
    const { rows: [item] } = await client.query<Item>(`
      SELECT i.card_id AS "cardId", i.card_version AS "cardVersion", c.status, c.version AS "currentVersion",
        u.version AS "customerVersion", c.initial_deduction AS "initialDeduction",
        clock_timestamp() < c.appointment_start_at + make_interval(mins => c.appointment_duration_min) AS "inProgress"
      FROM crm.completion_batch_items i
      JOIN crm.action_cards c ON c.shop_id = i.shop_id AND c.id = i.card_id
      JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
      WHERE i.shop_id = $1 AND i.batch_id = $2 AND i.card_id = $3 AND i.result_code IS NULL
      FOR UPDATE OF i, c`, [shopId, batchId, cardId]);
    if (!item) return;
    await client.query('SAVEPOINT completion_batch_card');
    const result = await this.decide(client, shopId, item);
    if (result === 'MISSING_INFO') await client.query('ROLLBACK TO SAVEPOINT completion_batch_card');
    await client.query('RELEASE SAVEPOINT completion_batch_card');
    await record(client, shopId, batchId, cardId, result);
  }

  private async decide(client: PoolClient, shopId: string, item: Item): Promise<ItemResult> {
    if (item.status !== 'pending' || item.currentVersion !== item.cardVersion || !item.initialDeduction) return 'NOT_PENDING';
    if (item.inProgress) return 'IN_PROGRESS';
    const versions = { cardVersion: item.cardVersion, customerVersion: item.customerVersion };
    const request = { ...versions, action: 'approve' as const, completionStep: 'all' as const, expectedDeduction: expected(item.initialDeduction) };
    let preview;
    try {
      preview = await previewCompletionAction(client, shopId, item.cardId, versions);
    } catch (error) {
      // 예약이 바뀌었으면 단건과 같이 승인 경로가 failed(target_changed)로 정리한다.
      if (error instanceof ApiError && error.code === 'INVALID_TRANSITION') {
        const outcome = await this.resolver.approve(client, shopId, item.cardId, request);
        return outcome.outcome === 'failed' ? 'TARGET_CHANGED' : 'NOT_PENDING';
      }
      throw error;
    }
    const codes = new Set(preview.warnings.map(({ code }) => code));
    const latest = preview.deduction;
    if (!latest || latest.needsChoice) return 'NEEDS_CHOICE';
    if (codes.has('INSUFFICIENT_BALANCE')) return 'NEGATIVE_BALANCE';
    if (![...codes].some((code) => SMS_OPTIONAL.has(code)) && (!preview.valid || [...codes].some((code) => SMS_MISSING.has(code)))) {
      return 'MISSING_INFO';
    }
    const original = item.initialDeduction;
    if (original.instrument !== latest.instrument || (original.passId ?? null) !== (latest.passId ?? null)) return 'INSTRUMENT_CHANGED';
    if (original.quantity !== latest.quantity) return 'AMOUNT_CHANGED';

    const outcome = await this.resolver.approve(client, shopId, item.cardId, request);
    if (outcome.outcome === 'failed') return 'TARGET_CHANGED';
    if (outcome.outcome === 'needs_input') return 'MISSING_INFO';
    if (outcome.message.status === 'needs_input' && outcome.message.reason !== 'missing_phone') return 'MISSING_INFO';
    return outcome.message.status === 'queued' || outcome.message.status === 'already_queued' ? 'queued' : 'completed_without_sms';
  }
}

async function record(client: PoolClient, shopId: string, batchId: string, cardId: string, result: ItemResult) {
  const { rowCount } = await client.query(`UPDATE crm.completion_batch_items SET result_code = $4, processed_at = clock_timestamp()
    WHERE shop_id = $1 AND batch_id = $2 AND card_id = $3 AND result_code IS NULL`, [shopId, batchId, cardId, result]);
  // 제외 판정은 "왜 안 됐어"에 답할 수 있게 남긴다(S8 형식이 정해지면 맞춘다).
  if (rowCount && result !== 'queued' && result !== 'completed_without_sms') {
    await client.query(`INSERT INTO crm.action_logs (shop_id, trace_id, causation_id, event_type, result_code)
      VALUES ($1, $2, NULL, 'completion_batch_skip', $3)`, [shopId, cardId, result]);
  }
}

async function summarize(client: PoolClient, shopId: string, batchId: string): Promise<ResolveBatchResult> {
  const { rows } = await client.query<{ cardId: string; customerName: string; result: ItemResult | null }>(`
    SELECT i.card_id AS "cardId", u.name AS "customerName", i.result_code AS result
      FROM crm.completion_batch_items i
      JOIN crm.action_cards c ON c.shop_id = i.shop_id AND c.id = i.card_id
      JOIN crm.customer u ON u.shop_id = c.shop_id AND u.id = c.customer_id
     WHERE i.shop_id = $1 AND i.batch_id = $2 ORDER BY i.seq`, [shopId, batchId]);
  const skippedCounts: ResolveBatchResult['skippedCounts'] = {};
  const pick = (code: ItemResult) => rows.filter(({ result }) => result === code).map(({ cardId, customerName }) => ({ cardId, customerName }));
  for (const { result } of rows) {
    if (result && result !== 'queued' && result !== 'completed_without_sms') skippedCounts[result] = (skippedCounts[result] ?? 0) + 1;
  }
  return {
    batchId, queued: pick('queued'), completedWithoutSms: pick('completed_without_sms'),
    skippedCounts, excludedInstrumentChanged: skippedCounts.INSTRUMENT_CHANGED ?? 0,
  };
}

function expected({ instrument, quantity, passId }: CompletionDeduction) {
  if (instrument === 'pass') return { instrument, quantity, passId: passId! };
  if (instrument === 'prepaid') return { instrument, quantity };
  return { instrument: 'skipped' as const, quantity: 0 as const };
}

function skipReasonOf(error: unknown): BatchSkipReason | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === 'COMPLETION_PREVIEW_REQUIRED') {
    return (error.details as { reason?: string }).reason === 'AMOUNT_CHANGED' ? 'AMOUNT_CHANGED' : 'INSTRUMENT_CHANGED';
  }
  if (error.code === 'VERSION_CONFLICT' || error.code === 'INVALID_TRANSITION' || error.code === 'NOT_FOUND') return 'NOT_PENDING';
  if (error.code === 'VALIDATION_FAILED') return 'MISSING_INFO';
  return null;
}

function readBatchRequest(input: unknown): ResolveBatchRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid([{ field: '', code: 'INVALID_TYPE' }]);
  const body = input as Record<string, unknown>;
  const unknown = Object.keys(body).filter((key) => key !== 'mode' && key !== 'dateScope');
  if (unknown.length) throw invalid(unknown.map((field) => ({ field, code: 'UNKNOWN_FIELD' })));
  if (body.mode !== 'all_ready') throw invalid([{ field: 'mode', code: body.mode === undefined ? 'REQUIRED' : 'INVALID_VALUE' }]);
  if (body.dateScope !== 'today' && body.dateScope !== 'any') {
    throw invalid([{ field: 'dateScope', code: body.dateScope === undefined ? 'REQUIRED' : 'INVALID_VALUE' }]);
  }
  return { mode: 'all_ready', dateScope: body.dateScope };
}
