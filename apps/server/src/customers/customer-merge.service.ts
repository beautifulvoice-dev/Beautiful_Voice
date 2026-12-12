import type { CustomerMergeMoved, CustomerMergeResponse, ErrorResponse } from '@bv/contracts';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { recordActionLog } from '../common/action-log';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import { CustomerSmsSync } from './customer-sms-sync';
import { CustomerService, invalid, UUID } from './customer.service';

type FieldError = { field: string; code: string };
interface MergeRequest { fromCustomerId: string; fromCustomerVersion: number; customerVersion: number; actionCardId?: string }

/** 카드가 바뀐 고객을 가리켜 닫았다 — 카드 닫힘은 남겨야 하니 던지지 않고 409 본문으로 돌려준다(멱등 재생도 같은 본문). */
export interface CustomerMergeRefused { success: false; data: null; error: ErrorResponse<'TARGET_CHANGED'> }

/**
 * 번호 합치기(정본 M6-R10, ST-M6-19, rev.3.1 §4.1.4). from 고객의 예약·기록·지갑·횟수권·문자·카드를 이 고객으로 옮긴다.
 * 옮기기는 DB 함수 crm.merge_customers(062)가 한 번에 한다. 여기서는 본문·카드 검사, 사전 안내 다시 맞추기, 행동 로그.
 * 되돌리기 없음 — 그래서 AI 경로는 이 함수를 늘 원장 확인 뒤에 부른다(ADR-0002 Tier 2 이상).
 */
@Injectable()
export class CustomerMergeService {
  constructor(private readonly customers: CustomerService, private readonly smsSync: CustomerSmsSync) {}

  async merge(client: PoolClient, shopId: string, customerId: string, body: unknown): Promise<CustomerMergeResponse | CustomerMergeRefused> {
    if (!UUID.test(customerId)) throw notFound();
    const request = parse(body);
    if (request.fromCustomerId === customerId) throw invalid([{ field: 'fromCustomerId', code: 'SAME_CUSTOMER' }]);
    // 매장 쓰기 잠금이 먼저 — 완료 승인·승격·예약 수정과 같은 순서로 카드·고객 행을 잡아 교착·경합이 없다(절대 규칙 4).
    await lockShopWrites(client, shopId);

    if (request.actionCardId) {
      const refused = await this.checkCard(client, shopId, request.actionCardId, request.fromCustomerId, customerId);
      if (refused) return refused;
    }

    const { rows: [{ r: result }] } = await client.query<{
      r: { result: string; moved?: CustomerMergeMoved; currentVersions?: { fromCustomerVersion: number; customerVersion: number } };
    }>(
      'SELECT crm.merge_customers($1, $2, $3, $4, $5) AS r',
      [shopId, request.fromCustomerId, customerId, request.fromCustomerVersion, request.customerVersion]);
    if (result.result === 'not_found') throw notFound();
    if (result.result === 'version_conflict') {
      throw new ApiError(409, 'VERSION_CONFLICT', '고객 정보가 바뀌었어요. 다시 불러온 뒤 합쳐 주세요.', { ...result.currentVersions });
    }
    if (result.result !== 'merged' || !result.moved) throw invalid([{ field: 'fromCustomerId', code: 'SAME_CUSTOMER' }]);

    // 이 두 고객 사이의 대기 중 병합 선택 카드는 모두 해결 — 고객 화면에서(카드 없이) 합쳐도 홈에 거꾸로 된 카드가 남지 않게.
    // 함수가 옮기며 customer_id = 남는 고객, conflicting_customer_id = 옮겨 간 고객으로 바꿔 적었다.
    await client.query(`UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
      WHERE shop_id = $1 AND kind = 'choice' AND follow_up_reason = 'merge_customers' AND status = 'pending'
        AND customer_id = $2 AND conflicting_customer_id = $3`, [shopId, customerId, request.fromCustomerId]);
    // 옮겨 온 앞으로 예약의 사전 안내를 이 고객 번호·수신 거부 기준으로(rev.3.1 §4.1.4 ④). 이미 보낸·승인한 문자는 건드리지 않는다.
    await this.smsSync.resyncPreVisit(client, shopId, customerId);
    await recordActionLog(client, shopId, customerId, { eventType: 'customer_merge', resultCode: 'merged' });
    return { success: true, data: { customer: await this.customers.get(client, shopId, customerId), moved: result.moved }, error: null };
  }

  /** 카드가 이 두 고객의 대기 중 합치기 카드인지, 카드가 생긴 뒤 두 고객이 바뀌지 않았는지(스냅샷 = 카드 생성 시각). */
  private async checkCard(client: PoolClient, shopId: string, cardId: string, fromId: string, toId: string): Promise<CustomerMergeRefused | null> {
    const { rows: [card] } = await client.query<{ status: string; customer_id: string; conflicting_customer_id: string }>(
      `SELECT status, customer_id, conflicting_customer_id FROM crm.action_cards
        WHERE shop_id = $1 AND id = $2 AND kind = 'choice' AND follow_up_reason = 'merge_customers' FOR UPDATE`, [shopId, cardId]);
    if (!card) throw new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없어요.');
    if (card.status !== 'pending' || card.customer_id !== fromId || card.conflicting_customer_id !== toId) {
      throw new ApiError(409, 'INVALID_TRANSITION', '지금은 이 카드로 합칠 수 없어요.');
    }
    // 시각은 SQL 안에서 견준다 — JS Date를 거치면 마이크로초가 잘려 같은 1ms 안의 저장을 "바뀜"으로 볼 수 있다.
    const { rows: [{ changed }] } = await client.query<{ changed: boolean | null }>(
      `SELECT bool_or(c.updated_at > a.created_at) AS changed FROM crm.customer c, crm.action_cards a
        WHERE c.shop_id = $1 AND c.id = ANY($2::uuid[]) AND a.shop_id = $1 AND a.id = $3`,
      [shopId, [fromId, toId], cardId]);
    if (!changed) return null;
    await client.query(`UPDATE crm.action_cards SET status = 'failed', failure_reason = 'target_changed', resolved_at = clock_timestamp()
      WHERE shop_id = $1 AND id = $2`, [shopId, cardId]);
    await recordActionLog(client, shopId, cardId, { eventType: 'customer_merge', resultCode: 'target_changed' });
    return {
      success: false, data: null,
      error: { code: 'TARGET_CHANGED', message: '카드가 생긴 뒤 고객 정보가 바뀌었어요. 고객 화면에서 다시 확인해 주세요.', details: {} },
    };
  }
}

function parse(body: unknown): MergeRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid([{ field: 'body', code: 'INVALID_VALUE' }]);
  const input = body as Record<string, unknown>;
  const errors: FieldError[] = [];
  const allowed = new Set(['fromCustomerId', 'fromCustomerVersion', 'customerVersion', 'actionCardId']);
  for (const field of Object.keys(input)) if (!allowed.has(field)) errors.push({ field, code: 'NOT_ALLOWED' });
  const uuid = (field: string, required: boolean) => {
    const value = input[field];
    if (value === undefined) { if (required) errors.push({ field, code: 'REQUIRED' }); return; }
    if (typeof value !== 'string' || !UUID.test(value)) errors.push({ field, code: 'INVALID_VALUE' });
  };
  const version = (field: string) => {
    const value = input[field];
    if (value === undefined) errors.push({ field, code: 'REQUIRED' });
    else if (!Number.isInteger(value) || (value as number) < 1) errors.push({ field, code: 'INVALID_VALUE' });
  };
  uuid('fromCustomerId', true);
  version('fromCustomerVersion');
  version('customerVersion');
  uuid('actionCardId', false);
  if (errors.length > 0) throw invalid(errors);
  return input as unknown as MergeRequest;
}

function notFound() { return new ApiError(404, 'NOT_FOUND', '고객을 찾을 수 없어요.'); }
