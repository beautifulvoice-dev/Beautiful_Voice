import type { CardEvidence, CardEvidencePage } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { UUID } from '../customers/customer.service';

/**
 * 카드의 근거가 된 연락 원문(PM 확정 12/24). 카드에 붙은 연락(contact_ids, 058)만 온 순서로 — 그 손님의 다른 연락은 내리지 않는다.
 * 목록(GET /api/actions)·폰 알림에는 원문을 싣지 않으려고 상세를 열 때만 따로 읽는다.
 * 원문이 없으면(말소·받아쓴 글 없음) text는 null이다. 요약으로 대신하지 않는다.
 */
export async function listCardEvidence(client: PoolClient, shopId: string, cardId: string): Promise<CardEvidencePage> {
  if (!UUID.test(cardId)) throw notFound();
  const { rowCount } = await client.query("SELECT 1 FROM crm.action_cards WHERE shop_id = $1 AND id = $2 AND status = 'pending'", [shopId, cardId]);
  if (!rowCount) throw notFound();
  const { rows } = await client.query<CardEvidence>(`
    SELECT i.id, i.channel, i.direction,
      to_char(i.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
      nullif(btrim(CASE WHEN i.channel = 'call' THEN i.transcript ELSE i.raw_text END), '') AS text
    FROM crm.action_cards a
    JOIN crm.inbound_contact i ON i.shop_id = a.shop_id AND i.id = ANY (a.contact_ids)
    WHERE a.shop_id = $1 AND a.id = $2 AND i.channel <> 'voice'
    ORDER BY i.occurred_at, i.id`, [shopId, cardId]);
  return { items: rows };
}

function notFound() { return new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없습니다.'); }
