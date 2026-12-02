import { isPromotable, matchCompletion, type CompletionCardHistory, type CompletionPass } from '@bv/scheduling/completion';
import type { PoolClient } from 'pg';
import { latestTraceEvent, recordActionLog } from '../common/action-log';

/** 매장 하나의 승격 결과. 워커가 로그·지표에 쓴다. */
export interface PromotionSummary {
  created: number;
  reopened: number;
  skipped: number;
}

interface Candidate {
  id: string; customerId: string; menuId: string | null; startAt: Date; durationMin: number;
  version: number; cycleSeq: number;
}

interface CardRow {
  id: string; appointmentId: string; status: CompletionCardHistory['status'];
  dismissReason: string | null; failureReason: string | null; appointmentVersion: number;
  startAt: Date | null; durationMin: number | null; menuId: string | null; cycleSeq: number;
}

/**
 * 종료 5분 전 완료 카드 승격(설계 14 §6-1).
 * 호출자(S9 1분 틱)가 매장별 트랜잭션을 열고 `app.shop_id` 설정과 `lockShopWrites`를 마친 뒤 호출한다.
 * 문자 설정·발송 활성화와 관계없이 실행한다.
 */
export async function promoteCompletionCards(client: PoolClient, shopId: string, now: Date): Promise<PromotionSummary> {
  const summary: PromotionSummary = { created: 0, reopened: 0, skipped: 0 };
  const { rows: [shop] } = await client.query<{ timezone: string | null }>('SELECT timezone FROM crm.shop WHERE id = $1', [shopId]);
  if (!shop) return summary;
  const timeZone = shop.timezone ?? 'Asia/Seoul';

  // 승격 시각이 지난 예정 예약만 고른다. 전날 종료 건 제외는 순수 판정이 매장 날짜로 한다(넉넉한 2일 창은 조회 범위만 줄인다).
  const { rows: candidates } = await client.query<Candidate>(`
    SELECT a.id, a.customer_id AS "customerId", a.menu_id AS "menuId", a.start_at AS "startAt",
      a.duration_min AS "durationMin", a.version, a.cycle_seq AS "cycleSeq"
    FROM crm.appointment_m1 a
    WHERE a.shop_id = $1 AND a.status = 'scheduled' AND a.customer_id IS NOT NULL
      AND a.start_at + make_interval(mins => greatest(0, a.duration_min - 5)) <= $2
      AND a.start_at + make_interval(mins => a.duration_min) >= $2::timestamptz - interval '2 days'
    ORDER BY a.start_at, a.id`, [shopId, now]);
  if (candidates.length === 0) return summary;

  const { rows: cardRows } = await client.query<CardRow>(`
    SELECT id, appointment_id AS "appointmentId", status, dismiss_reason AS "dismissReason", failure_reason AS "failureReason",
      appointment_version AS "appointmentVersion", appointment_start_at AS "startAt",
      appointment_duration_min AS "durationMin", appointment_menu_id AS "menuId", cycle_seq AS "cycleSeq"
    FROM crm.action_cards
    WHERE shop_id = $1 AND kind = 'completion_cycle' AND appointment_id = ANY($2::uuid[])`,
  [shopId, candidates.map(({ id }) => id)]);

  for (const appointment of candidates) {
    const cards = cardRows.filter((card) => card.appointmentId === appointment.id);
    const decision = isPromotable({
      appointment: { ...appointment, status: 'scheduled', staffId: null }, now, timeZone,
      cards: cards.map((card) => ({
        status: card.status, cycleSeq: card.cycleSeq,
        reason: card.status === 'failed' ? card.failureReason : card.dismissReason,
        snapshot: { startAt: card.startAt ?? new Date(NaN), durationMin: card.durationMin ?? -1, menuId: card.menuId },
      })),
    });
    // ASSUMPTION: 동일 스냅샷 건너뜀·전날 미완료 기록은 S8·S9 로그 중복 방지 규칙이 정해지면 남긴다(매 틱 반복 기록 방지).
    if (!decision.promote) { summary.skipped += 1; continue; }

    const sameCycle = cards.find((card) => card.cycleSeq === appointment.cycleSeq);
    // 018 트리거는 재활성화 시 예약 버전 증가를 요구한다. 어기면 매장 트랜잭션 전체가 중단되므로 먼저 건너뛴다.
    if (sameCycle && sameCycle.appointmentVersion >= appointment.version) { summary.skipped += 1; continue; }

    const deduction = JSON.stringify(await initialDeduction(client, shopId, appointment));
    if (sameCycle) {
      const { rowCount } = await client.query(`
        UPDATE crm.action_cards
           SET status = 'pending', dismiss_reason = NULL, resolved_at = NULL, customer_id = $3,
               appointment_version = $4, available_at = $5, initial_deduction = $6::jsonb
         WHERE shop_id = $1 AND id = $2 AND kind = 'completion_cycle' AND status = 'dismissed' AND dismiss_reason = 'rescheduled'`,
      [shopId, sameCycle.id, appointment.customerId, appointment.version, now, deduction]);
      // 예약 스냅샷 칸은 018 트리거(capture_completion_appointment)가 재활성화 때 현재 예약 값으로 채운다.
      if (rowCount) {
        const cause = await latestTraceEvent(client, shopId, sameCycle.id, ['completion_promotion']);
        await recordActionLog(client, shopId, sameCycle.id, { eventType: 'completion_promotion', resultCode: 'reopened' }, cause);
        summary.reopened += 1;
      } else summary.skipped += 1;
    } else {
      const { rows: [card] } = await client.query<{ id: string }>(`
        INSERT INTO crm.action_cards
          (shop_id, customer_id, appointment_id, appointment_version, cycle_seq, kind, available_at, initial_deduction)
        VALUES ($1, $2, $3, $4, $5, 'completion_cycle', $6, $7::jsonb) RETURNING id`,
      [shopId, appointment.customerId, appointment.id, appointment.version, appointment.cycleSeq, now, deduction]);
      await recordActionLog(client, shopId, card!.id, { eventType: 'completion_promotion', resultCode: 'created' });
      summary.created += 1;
    }
  }
  return summary;
}

/**
 * 승격 시점의 최초 차감안(횟수권 → 선불금 → 생략). 승인은 이 값과 최신 계산을 비교한다.
 * ASSUMPTION: 원장 선택이 필요한 경우(D3, 카본 확인 대기)는 `skipped`로 저장하고, 미리 보기·승인이 선택을 요구한다.
 */
export async function initialDeduction(client: PoolClient, shopId: string, appointment: Pick<Candidate, 'customerId' | 'menuId'>) {
  const { rows: [menu] } = await client.query<{ defaultPrice: number }>(
    'SELECT default_price AS "defaultPrice" FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, appointment.menuId]);
  const { rows: passRows } = await client.query<Omit<CompletionPass, 'remainingSessions'> & { remaining: string }>(`
    SELECT p.id, p.menu_id AS "menuId", p.is_primary AS "isPrimary", p.is_active AS "isActive", p.created_at AS "issuedAt",
      coalesce(sum(e.signed_delta), 0)::bigint AS remaining
    FROM crm.customer_pass p
    LEFT JOIN crm.wallet_entry e ON e.shop_id = p.shop_id AND e.customer_id = p.customer_id
      AND e.pass_id = p.id AND e.deleted_at IS NULL
    WHERE p.shop_id = $1 AND p.customer_id = $2
    GROUP BY p.id ORDER BY p.created_at, p.id`, [shopId, appointment.customerId]);
  const { rows: [prepaid] } = await client.query<{ total: string }>(`
    SELECT coalesce(sum(signed_delta), 0)::bigint AS total FROM crm.wallet_entry
     WHERE shop_id = $1 AND customer_id = $2 AND unit_type = 'amount' AND pass_id IS NULL AND deleted_at IS NULL`,
  [shopId, appointment.customerId]);
  const match = matchCompletion({
    menu: { menuId: appointment.menuId, defaultPrice: menu?.defaultPrice ?? null },
    passes: passRows.map(({ remaining, ...pass }) => ({ ...pass, remainingSessions: Number(remaining) })),
    prepaidBalance: Number(prepaid!.total),
  });
  return { instrument: match.instrument, quantity: match.quantity, ...(match.passId && { passId: match.passId }) };
}
