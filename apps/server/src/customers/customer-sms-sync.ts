import { Injectable } from '@nestjs/common';
import { normalizePhone } from '@bv/customers';
import type { PoolClient } from 'pg';
import { ROOT_CARD_OF_SENDER, recordAfter } from '../common/action-log';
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
    const { rows } = await client.query<{ trace: string }>(`
      WITH cancelled AS (
        UPDATE crm.sms_messages SET status = 'cancelled', cancel_reason = $3
        WHERE shop_id = $1 AND customer_id = $2
          AND ((kind = 'pre_visit_auto' AND status IN ('scheduled', 'blocked_missing_vars'))
            OR (kind = 'post_visit_approved' AND status = 'queued'))
        RETURNING id, kind, action_card_id, created_at)
      SELECT ${ROOT_CARD_OF_SENDER} AS trace
        FROM cancelled m JOIN crm.action_cards sender ON sender.shop_id = $1 AND sender.id = m.action_card_id
       WHERE m.kind = 'post_visit_approved'
       ORDER BY m.created_at, m.id`, [shopId, customerId, reason]);
    // BEA-218: 승인 사후 문자 취소를 원래 완료 카드의 trace에 남긴다(사전 안내는 카드 trace가 없다).
    for (const { trace } of rows) {
      await recordAfter(client, shopId, trace, { eventType: 'post_visit_cancel', resultCode: reason },
        ['post_visit_queue', 'post_visit_dispatch', 'follow_up_card']);
    }
  }

  /** 옵마(완료 카드): 그 고객의 미승인 문자 카드·[다시 보내기] 카드를 무효로 한다. */
  async invalidateSmsCards(client: PoolClient, shopId: string, customerId: string, reason: CustomerSmsReason): Promise<void> {
    // 문자 카드는 지금 sms_follow_up 하나다. 수신 거부면 전부 무효로 한다.
    // 번호 변경이면 옛 번호로 만든 [다시 보내기](phone_changed)만 무효로 한다 — [빈칸 채우기](번호 없음·양식)는
    // 처리할 때 그때 번호를 쓰므로 새 번호에도 그대로 맞다(지우면 사후 문자가 영영 안 나간다).
    const { rows } = await client.query<{ trace: string }>(`
      UPDATE crm.action_cards SET status = 'dismissed', dismiss_reason = $3, resolved_at = clock_timestamp()
      WHERE shop_id = $1 AND customer_id = $2 AND kind = 'sms_follow_up' AND status = 'pending'
        AND ($3 = 'sms_opt_out' OR follow_up_reason = 'phone_changed')
      RETURNING source_action_card_id AS trace`, [shopId, customerId, reason]);
    for (const { trace } of rows) {
      await recordAfter(client, shopId, trace, { eventType: 'follow_up_card', resultCode: 'dismissed' },
        ['post_visit_cancel', 'follow_up_card', 'post_visit_queue']);
    }
  }

  /**
   * 옵마(완료 카드): 번호가 바뀌어 취소된 "승인했지만 아직 안 보낸 사후 문자"(post_visit_approved)마다
   * 새 번호로 보낼 [다시 보내기] 카드를 만든다(rev.3.1 §4.1-3 ②). 번호 변경 때만 부른다 — 카드 무효 뒤라 새 카드가 지워지지 않는다.
   */
  async reissueApprovedPostVisit(client: PoolClient, shopId: string, customerId: string): Promise<void> {
    const { rows: [customer] } = await client.query<{ phone: string | null; active: boolean; sms_opt_out: boolean }>(
      'SELECT phone, active, sms_opt_out FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
    // 새 번호가 없거나 유선번호이거나 수신 거부면 만들지 않는다(§4.1-3 ②). 나중에 휴대폰 번호가 들어오면 그때 만든다.
    const phone = customer?.phone ? normalizePhone(customer.phone) : null;
    if (!customer?.active || customer.sms_opt_out || !phone?.ok || phone.kind !== 'mobile') return;
    // 번호 변경으로 취소된 승인 사후 문자 중 아직 다시 보낼 카드가 없는 것마다 한 장. 원래 완료 카드가 그 회차에서
    // 여전히 승인 상태여야 한다(완료를 되돌렸으면 다시 보내지 않는다).
    // ASSUMPTION: 원장이 보류했거나 수신 거부로 닫힌 문자는 번호가 다시 바뀌어도 다시 만들지 않는다.
    const { rows } = await client.query<{ trace: string }>(`
      INSERT INTO crm.action_cards (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at,
        source_action_card_id, follow_up_reason, source_sms_id)
      SELECT m.shop_id, m.customer_id, m.appointment_id, a.version, a.cycle_seq, 'sms_follow_up', clock_timestamp(),
        root.id, 'phone_changed', m.id
      FROM crm.sms_messages m
      JOIN crm.action_cards sender ON sender.shop_id = m.shop_id AND sender.id = m.action_card_id
      JOIN crm.action_cards root ON root.shop_id = m.shop_id
        AND root.id = CASE WHEN sender.kind = 'completion_cycle' THEN sender.id ELSE sender.source_action_card_id END
      JOIN crm.appointment_m1 a ON a.shop_id = m.shop_id AND a.id = m.appointment_id
      WHERE m.shop_id = $1 AND m.customer_id = $2 AND m.kind = 'post_visit_approved'
        AND m.status = 'cancelled' AND m.cancel_reason = 'phone_changed'
        AND root.kind = 'completion_cycle' AND root.status = 'resolved' AND root.customer_id = m.customer_id
        AND a.status = 'completed' AND a.customer_id = m.customer_id AND a.cycle_seq = root.cycle_seq
        -- 그 회차 차감을 취소했으면(F02-a) 취소된 차감 값을 안내하는 문자라 다시 만들지 않는다.
        AND NOT EXISTS (SELECT 1 FROM crm.wallet_entry w WHERE w.shop_id = m.shop_id AND w.appointment_id = m.appointment_id
          AND w.cycle_seq = root.cycle_seq AND w.label = 'deduct_cancel')
        AND NOT EXISTS (SELECT 1 FROM crm.action_cards r WHERE r.shop_id = m.shop_id AND r.source_sms_id = m.id
          AND (r.status IN ('pending', 'resolved') OR r.dismiss_reason IN ('user', 'sms_opt_out')))
      ORDER BY m.created_at, m.id
      ON CONFLICT DO NOTHING
      RETURNING source_action_card_id AS trace`, [shopId, customerId]);
    for (const { trace } of rows) {
      await recordAfter(client, shopId, trace, { eventType: 'follow_up_card', resultCode: 'created' }, ['post_visit_cancel']);
    }
  }

  /** 주드(문자 엔진): 앞으로 예약의 사전 안내를 지금 번호·수신 거부 기준으로 다시 만든다. */
  async resyncPreVisit(client: PoolClient, shopId: string, customerId: string): Promise<void> {
    const { rows } = await client.query<{ id: string }>(`
      SELECT id FROM crm.appointment_m1 WHERE shop_id = $1 AND customer_id = $2
        AND status = 'scheduled' AND start_at > clock_timestamp() ORDER BY start_at, id`, [shopId, customerId]);
    for (const { id } of rows) await syncPreVisit(client, shopId, id);
  }
}
