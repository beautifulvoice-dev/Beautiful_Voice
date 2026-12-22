import { readNaverNotification } from '@bv/judgment/naver-rules';
import type { PoolClient } from 'pg';
import { lockShopWrites } from '../common/shop-lock';
import type { DatabaseService } from '../database.service';
import { planBookingConfirmation } from '../sms/booking-confirmation';

// 네이버 "예약 요청" 카드를 원장이 수락하면 네이버에서도 그 요청을 확정한다(ST-M9-11, 3-3-R1~R4, M9-R7).
// - 넣는 곳: 카드 수락과 같은 트랜잭션. 수락이 롤백되면 작업도 없다.
// - 네이버가 이미 확정한 알림에서 만든 카드는 넣지 않는다(3-3-R1). 요청인지는 카드를 만든 알림을 같은 규칙으로 다시 읽어 안다.
// - 실행기가 다루는 시험 계정(test_account) 매장만 넣는다. 연결이 없거나 off·live면 처리할 실행기가 없어 문자만 보류되므로 넣지 않는다(D-180).
//   live를 여는 날 naver-runner.main.ts의 writeModes와 함께 넓힌다.
// - 확정 문자는 네이버 확정이 성공한 뒤에 잡는다(D-127). 실행기가 성공을 남긴 다음 releaseHeldConfirmation을 부른다.
// ASSUMPTION: 확정에 실패하면 문자는 보류된 채이고 작업 줄(failed·blocked)만 남는다. "네이버 반영 실패" 후속 조치 카드(D-178)는 다음 PR.

const DEADLINE_MS = 4 * 60_000;
/** 늦게 수락해 4분이 이미 지났어도 한 번은 해 본다(한 번 다시 시도할 시간까지). ASSUMPTION: 3-3-R2는 늦은 수락을 정하지 않았다. */
const LATE_ACCEPT_MS = 60_000;

/** 요청 확정 작업을 넣었으면 true. 매장 쓰기 잠금 안에서 부른다. */
export async function queueNaverConfirm(client: PoolClient, shopId: string, input: {
  cardId: string; contactId: string | null; appointmentId: string; appointmentVersion: number; startAt: string; now?: Date;
}): Promise<boolean> {
  if (input.contactId === null) return false;
  const { rows: [row] } = await client.query<{ label: string | null; text: string | null; occurredAt: Date; traceId: string | null }>(`
    SELECT c.sender_label AS label, c.raw_text AS text, c.occurred_at AS "occurredAt", c.trace_id AS "traceId"
      FROM crm.inbound_contact c
      JOIN crm.naver_connection n ON n.shop_id = c.shop_id
     WHERE c.shop_id = $1 AND c.id = $2 AND c.channel = 'naver'
       AND n.status = 'connected' AND n.write_mode = 'test_account' AND n.consented_at IS NOT NULL`, [shopId, input.contactId]);
  if (!row?.text) return false;
  const reading = readNaverNotification(row.label ?? '', row.text, row.occurredAt);
  if (reading.result !== 'slot' || reading.kind !== 'request') return false;
  // ASSUMPTION: 원장이 시각을 고쳐 수락하면 손님이 요청한 시각과 달라 네이버에서 확정하지 않는다(원장이 네이버에서 직접 처리).
  if (Date.parse(reading.startAt) !== Date.parse(input.startAt)) return false;
  const now = input.now ?? new Date();
  const deadline = new Date(Math.max(row.occurredAt.getTime() + DEADLINE_MS, now.getTime() + LATE_ACCEPT_MS));
  const { rowCount } = await client.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
      naver_booking_ref, max_attempts, requested_at, deadline_at, trace_id, source_card_id)
    VALUES ($1, 'confirm_request', 'appointment', $2, $3, $4, $5, $6, 2, clock_timestamp(), $7, $8, $9)
    ON CONFLICT (shop_id, idempotency_key) DO NOTHING`,
  [shopId, input.appointmentId, input.appointmentVersion, `confirm_request:appointment:${input.appointmentId}:${input.appointmentVersion}`,
    reading.startAt, reading.bookingRef, deadline, row.traceId, input.cardId]);
  return rowCount === 1;
}

/** 요청 확정이 성공한 작업의 보류 문자를 대기 줄에 넣는다. 두 번 불러도 한 통이다(등록 확정 문자는 예약마다 하나). */
export async function releaseHeldConfirmation(db: Pick<DatabaseService, 'withShop'>, shopId: string, jobId: string): Promise<void> {
  await db.withShop(shopId, async (client) => {
    await lockShopWrites(client, shopId);
    const { rows: [held] } = await client.query<{ appointmentId: string; omitCustomerName: boolean }>(`
      SELECT a.id AS "appointmentId", coalesce((c.payload->'heldConfirmation'->>'omitCustomerName')::boolean, false) AS "omitCustomerName"
        FROM crm.naver_job j
        JOIN crm.action_cards c ON c.shop_id = j.shop_id AND c.id = j.source_card_id
        JOIN crm.appointment a ON a.shop_id = j.shop_id AND a.id = j.target_id
       WHERE j.shop_id = $1 AND j.id = $2 AND j.kind = 'confirm_request' AND j.status = 'succeeded'
         AND c.payload ? 'heldConfirmation' AND a.status = 'scheduled'`, [shopId, jobId]);
    if (held) await planBookingConfirmation(client, shopId, held.appointmentId, { send: true, omitCustomerName: held.omitCustomerName });
  });
}
