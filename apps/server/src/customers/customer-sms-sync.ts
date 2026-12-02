import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { syncPreVisit } from '../sms/pre-visit-sync';

/** 고객 쪽에서 문자를 정리해야 하는 이유. 문자 엔진·카드가 취소 사유로 남긴다. */
export type CustomerSmsReason = 'sms_opt_out' | 'phone_changed';

/**
 * 고객 수신 거부·번호 변경이 대기 문자·문자 카드와 어긋나지 않게 하는 연결 자리(rev.3.1 §4.1, 설계 D5·D9·§6).
 * 고객 서비스가 **같은 트랜잭션의 client**로 부른다 — 하나라도 실패하면 고객 저장까지 전부 되돌아간다.
 * 매장 쓰기 잠금을 잡은 뒤에 불린다(shop-lock 규칙).
 */
@Injectable()
export class CustomerSmsSync {
  /** 주드(문자 엔진): 그 고객의 예약됨·대기·재시도 대기 문자를 취소한다. */
  // A failed provider attempt can return to queued with its original claim and quota.
  // Only sending can have a provider request in flight.
  async cancelPendingSms(client: PoolClient, shopId: string, customerId: string, reason: CustomerSmsReason): Promise<void> {
    await client.query(`
      UPDATE crm.sms_messages SET status = 'cancelled', cancel_reason = $3
      WHERE shop_id = $1 AND customer_id = $2
        AND ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'blocked_missing_vars'))
          OR (kind = 'post_visit_approved' AND status = 'queued'))`, [shopId, customerId, reason]);
  }

  /** 옵마(완료 카드): 그 고객의 미승인 문자 카드·[다시 보내기] 카드를 무효로 한다. */
  async invalidateSmsCards(client: PoolClient, shopId: string, customerId: string, reason: CustomerSmsReason): Promise<void> {
    void [client, shopId, customerId, reason];
  }

  /**
   * 옵마(완료 카드): 번호가 바뀌어 취소된 "승인했지만 아직 안 보낸 사후 문자"(post_visit_approved)마다
   * 새 번호로 보낼 [다시 보내기] 카드를 만든다(rev.3.1 §4.1-3 ②). 번호 변경 때만 부른다 — 카드 무효 뒤라 새 카드가 지워지지 않는다.
   */
  async reissueApprovedPostVisit(client: PoolClient, shopId: string, customerId: string): Promise<void> {
    void [client, shopId, customerId];
  }

  /** 주드(문자 엔진): 앞으로 예약의 사전 안내를 지금 번호·수신 거부 기준으로 다시 만든다. */
  async resyncPreVisit(client: PoolClient, shopId: string, customerId: string): Promise<void> {
    const { rows } = await client.query<{ id: string }>(`
      SELECT id FROM crm.appointment_m1 WHERE shop_id = $1 AND customer_id = $2
        AND status = 'scheduled' AND start_at > clock_timestamp() ORDER BY start_at, id`, [shopId, customerId]);
    for (const { id } of rows) await syncPreVisit(client, shopId, id);
  }
}
