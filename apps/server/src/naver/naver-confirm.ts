import { readNaverNotification } from '@bv/judgment/naver-rules';
import type { PoolClient } from 'pg';
import { errorCause } from '../common/error-cause';
import { lockShopWrites } from '../common/shop-lock';
import type { DatabaseService } from '../database.service';
import { planBookingConfirmation } from '../sms/booking-confirmation';

// 네이버 "예약 요청" 카드를 원장이 수락하면 네이버에서도 그 요청을 확정한다(ST-M9-11, 3-3-R1~R4, M9-R7).
// - 넣는 곳: 카드 수락과 같은 트랜잭션. 수락이 롤백되면 작업도 없다.
// - 네이버가 이미 확정한 알림에서 만든 카드는 넣지 않는다(3-3-R1). 요청인지는 카드를 만든 알림을 같은 규칙으로 다시 읽어 안다.
// - 실행기가 다루는 시험 계정(test_account) 매장만 넣는다. 연결이 없거나 off·live면 처리할 실행기가 없어 문자만 보류되므로 넣지 않는다(D-180).
//   live를 여는 날 naver-runner.main.ts의 writeModes와 함께 넓힌다.
// - 확정 문자는 네이버 확정이 성공한 뒤에 잡는다(D-127). 실행기가 releaseHeldConfirmations로 푼다.
// - 원장이 시각을 고쳐 수락하면 네이버에는 손님이 요청한 시각이 남아 확정하지 않는다. 확정 문자는 보류하고
//   "네이버에서 시각을 맞춰 주세요" 후속 조치 카드를 띄운다(D-186). 카드 처리는 naver-follow-up.ts.
// ASSUMPTION: 확정에 실패하면 문자는 보류된 채이고 작업 줄(failed·blocked)만 남는다. "네이버 반영 실패" 후속 조치 카드(D-178)는 다음 PR.

const DEADLINE_MS = 4 * 60_000;
/** 늦게 수락해 4분이 이미 지났어도 한 번은 해 본다(한 번 다시 시도할 시간까지). ASSUMPTION: 3-3-R2는 늦은 수락을 정하지 않았다. */
const LATE_ACCEPT_MS = 60_000;

/**
 * 네이버 요청이면 확정 작업을 넣는다. 매장 쓰기 잠금 안에서 부른다.
 * queued = 작업을 넣음(문자는 성공 뒤), time_changed = 원장이 시각을 고쳐 확정하지 않음(문자 보류 + 후속 조치 카드, D-186), null = 네이버 요청이 아님.
 */
export async function queueNaverConfirm(client: PoolClient, shopId: string, input: {
  cardId: string; contactId: string | null; appointmentId: string; appointmentVersion: number; startAt: string; now?: Date;
}): Promise<{ result: 'queued' } | { result: 'time_changed'; requestedStartAt: string } | null> {
  if (input.contactId === null) return null;
  const { rows: [row] } = await client.query<{ label: string | null; text: string | null; occurredAt: Date; traceId: string | null }>(`
    SELECT c.sender_label AS label, c.raw_text AS text, c.occurred_at AS "occurredAt", c.trace_id AS "traceId"
      FROM crm.inbound_contact c
      JOIN crm.naver_connection n ON n.shop_id = c.shop_id
     WHERE c.shop_id = $1 AND c.id = $2 AND c.channel = 'naver'
       AND n.status = 'connected' AND n.write_mode = 'test_account' AND n.consented_at IS NOT NULL`, [shopId, input.contactId]);
  if (!row?.text) return null;
  const reading = readNaverNotification(row.label ?? '', row.text, row.occurredAt);
  if (reading.result !== 'slot' || reading.kind !== 'request') return null;
  // 3-3-R3: 고친 시각은 네이버의 요청과 달라 확정하지 않는다 — 원장이 네이버에서 시각을 맞춘다(D-186).
  if (Date.parse(reading.startAt) !== Date.parse(input.startAt)) return { result: 'time_changed', requestedStartAt: reading.startAt };
  const now = input.now ?? new Date();
  const deadline = new Date(Math.max(row.occurredAt.getTime() + DEADLINE_MS, now.getTime() + LATE_ACCEPT_MS));
  const { rowCount } = await client.query(`
    INSERT INTO crm.naver_job (shop_id, kind, target_kind, target_id, target_version, idempotency_key, slot_start_at,
      naver_booking_ref, max_attempts, requested_at, deadline_at, trace_id, source_card_id)
    VALUES ($1, 'confirm_request', 'appointment', $2, $3, $4, $5, $6, 2, clock_timestamp(), $7, $8, $9)
    ON CONFLICT (shop_id, idempotency_key) DO NOTHING`,
  [shopId, input.appointmentId, input.appointmentVersion, `confirm_request:appointment:${input.appointmentId}:${input.appointmentVersion}`,
    reading.startAt, reading.bookingRef, deadline, row.traceId, input.cardId]);
  return rowCount === 1 ? { result: 'queued' } : null;
}

/** 이보다 오래된 확정은 뒤늦게 문자를 보내지 않는다(#386 리뷰). */
const RELEASE_WITHIN = '1 day';

/**
 * 네이버 확정이 성공했는데 아직 풀지 않은 보류 문자를 모두 대기 줄에 넣는다. 실행기가 성공 직후와 30초마다 부른다.
 * 성공을 남긴 뒤 문자를 잡다가 실패하거나 실행기가 꺼져도, 카드의 heldConfirmation이 남아 있으니 다음에 다시 한다.
 * 한 건의 실패가 다른 건을 막지 않는다. 실패한 건수를 돌려준다.
 */
export async function releaseHeldConfirmations(db: Pick<DatabaseService, 'withShop' | 'withSystem'>): Promise<number> {
  const shops = await db.withSystem(async (client) => (await client.query<{ id: string }>(
    "SELECT shop_id AS id FROM crm.naver_connection WHERE status = 'connected' AND write_mode = 'test_account' ORDER BY shop_id")).rows);
  let failed = 0;
  for (const shop of shops) {
    // 매장 쓰기 잠금은 풀 것이 있을 때만 잡는다.
    const jobs = await db.withShop(shop.id, async (client) => (await client.query<{ id: string }>(`
      SELECT j.id FROM crm.naver_job j JOIN crm.action_cards c ON c.shop_id = j.shop_id AND c.id = j.source_card_id
       WHERE j.shop_id = $1 AND j.kind = 'confirm_request' AND j.status = 'succeeded'
         AND j.finished_at > clock_timestamp() - interval '${RELEASE_WITHIN}' AND c.payload ? 'heldConfirmation'
       ORDER BY j.finished_at, j.id`, [shop.id])).rows);
    for (const job of jobs) {
      try {
        await release(db, shop.id, job.id);
      } catch (error) {
        failed += 1;
        console.error(`naver confirmation sms failed in shop ${shop.id}: ${errorCause(error)}`);
      }
    }
  }
  return failed;
}

/** 문자를 잡고 카드의 보류 표시를 지운다 — 한 트랜잭션이라 문자 없이 표시만 사라지지 않는다. 두 번 불러도 한 통이다. */
async function release(db: Pick<DatabaseService, 'withShop'>, shopId: string, jobId: string): Promise<void> {
  await db.withShop(shopId, async (client) => {
    await lockShopWrites(client, shopId);
    const { rows: [held] } = await client.query<{ cardId: string; appointmentId: string; scheduled: boolean; omitCustomerName: boolean }>(`
      SELECT c.id AS "cardId", a.id AS "appointmentId", a.status = 'scheduled' AS scheduled,
             coalesce((c.payload->'heldConfirmation'->>'omitCustomerName')::boolean, false) AS "omitCustomerName"
        FROM crm.naver_job j
        JOIN crm.action_cards c ON c.shop_id = j.shop_id AND c.id = j.source_card_id
        JOIN crm.appointment a ON a.shop_id = j.shop_id AND a.id = j.target_id
       WHERE j.shop_id = $1 AND j.id = $2 AND j.status = 'succeeded' AND c.payload ? 'heldConfirmation'`, [shopId, jobId]);
    if (!held) return;
    // 그 사이 취소한 예약이면 문자 없이 표시만 지운다.
    if (held.scheduled) await planBookingConfirmation(client, shopId, held.appointmentId, { send: true, omitCustomerName: held.omitCustomerName });
    await client.query("UPDATE crm.action_cards SET payload = payload - 'heldConfirmation' WHERE shop_id = $1 AND id = $2", [shopId, held.cardId]);
  });
}
