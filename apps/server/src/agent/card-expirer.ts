// A6 카드 만료 — 만료 시각이 지난 대기 홈 카드를 닫고 결과를 남긴다(명세 2.4절 "만료(알림 없이 닫힘)", K-R9 마지막 줄).
// 지금은 대기 목록이 만료 카드를 숨기고 수락이 409 CARD_EXPIRED를 낼 뿐, 카드는 pending으로 남아 결과(expired)·사건(card.expired)이
// 없었다 → 만료 건수(KPI, 장산점 "만료 5장")를 셀 수 없었다.
// - 닫기 = dismissed + dismiss_reason 'expired'(058). 결과는 같은 트랜잭션에서 recordCardOutcome(outcome 'expired', 분모 밖, ST-M12-22).
// - 등록·문의·변경·취소 카드만. 완료 카드·지갑 카드 등은 저마다 만료 규칙이 있다.
// - 알림(당일 즉시·30분 재알림·만료 60분 전)은 앱이 목록의 startAt·expiresAt으로 띄운다(apk DEC-019·DEC-029). 서버는 알림을 보내지 않는다.
import type { PoolClient } from 'pg';
import { recordCardOutcome } from '../common/card-outcome';
import type { SourceChannel } from '../common/source-channel';
import type { DatabaseService } from '../database.service';

export const EXPIRE_BATCH = 100;
export const HOME_KINDS = ['booking_registration', 'inquiry', 'booking_change', 'booking_cancel'] as const;
type HomeKind = (typeof HOME_KINDS)[number];

/** 매장 하나의 만료 카드를 닫는다. 닫은 장수. */
export async function expireCards(db: DatabaseService, shopId: string, now: Date = new Date()): Promise<number> {
  return db.withShop(shopId, async (client) => {
    const { rows } = await client.query<{ id: string; kind: HomeKind; contact_id: string | null; channel: SourceChannel | null }>(`
      WITH due AS MATERIALIZED (
        SELECT id FROM crm.action_cards
         WHERE shop_id = $1 AND status = 'pending' AND kind = ANY($2::text[]) AND expires_at <= $3
         ORDER BY expires_at, id LIMIT ${EXPIRE_BATCH} FOR UPDATE SKIP LOCKED)
      UPDATE crm.action_cards a SET status = 'dismissed', dismiss_reason = 'expired', resolved_at = clock_timestamp()
        FROM due WHERE a.shop_id = $1 AND a.id = due.id
      RETURNING a.id, a.kind, a.contact_id,
        (SELECT c.channel FROM crm.inbound_contact c WHERE c.shop_id = a.shop_id AND c.id = a.contact_id) AS channel`,
    [shopId, HOME_KINDS, now]);
    for (const card of rows) await record(client, shopId, card);
    return rows.length;
  });
}

function record(client: PoolClient, shopId: string, card: { id: string; kind: HomeKind; contact_id: string | null; channel: SourceChannel | null }) {
  return recordCardOutcome(client, shopId, {
    cardId: card.id, cardKind: card.kind === 'booking_registration' ? 'booking' : card.kind, outcome: 'expired', actor: 'system',
    ...(card.contact_id === null || card.channel === null ? {} : { contactId: card.contact_id, channel: card.channel }),
  });
}
