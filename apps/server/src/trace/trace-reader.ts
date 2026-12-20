// A10 한 연락의 기록을 한 줄로 읽는다(L-R2, AC-LOG-1). 운영 조회·테스트가 쓴다.
// 사건마다 causation_id가 바로 앞 사건을 가리킨다. 첫 사건(앞이 없음)부터 따라가며, 갈라지거나 끊기면 broken으로 알린다.
// 기록에는 코드와 숫자만 있다(L-R4) — 이 함수도 그 칸만 돌려준다.
import type { PoolClient } from 'pg';

export interface TraceEvent {
  id: string;
  causationId: string | null;
  eventType: string;
  resultCode: string;
  reasonCode: string | null;
}

export interface TraceLine { events: TraceEvent[]; broken: boolean }

export async function readTrace(client: PoolClient, shopId: string, traceId: string): Promise<TraceLine> {
  const { rows } = await client.query<TraceEvent>(`
    SELECT id, causation_id AS "causationId", event_type AS "eventType", result_code AS "resultCode", reason_code AS "reasonCode"
      FROM crm.event_log
     WHERE shop_id = $1 AND trace_id = $2 AND event_type <> 'ops.log_query'
     ORDER BY recorded_at, id`, [shopId, traceId]);
  const next = new Map<string | null, TraceEvent[]>();
  for (const row of rows) next.set(row.causationId, [...(next.get(row.causationId) ?? []), row]);
  const events: TraceEvent[] = [];
  let at: string | null = null;
  for (;;) {
    const children: TraceEvent[] = next.get(at) ?? [];
    if (children.length !== 1) break;
    events.push(children[0]!);
    at = children[0]!.id;
  }
  return { events, broken: events.length !== rows.length };
}
