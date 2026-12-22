// A9 말소 시계(명세 2.7절, AC-PRV-1·3·4·5·6·8). 기한이 지난 받은 연락의 본문·받아쓴 글·녹음 키·번호·표시 이름을 지운다.
// - 판정한 연락(ignored·context·kakao_group 등): 판정 작업자가 적은 purge_due_at(판정 + 72시간, 받는 즉시 지우는 사유는 판정 시각).
// - 판정 못 한 연락(received·transcribed·failed): 첫 서버 수신 received_at + 72시간. 재시도·재전송으로 기한이 늘지 않는다.
// - 카드·자동 등록 예약에 이어진 연락은 crm.erase_inbound_contact가 지우지 않는다(false). 그러면 기한을 'infinity'로 두어 다시 집지 않는다.
//   NULL로 비우면 판정 못 한 연락은 받은 시각 조건으로 매분 다시 집힌다(#338 리뷰). 판정 작업자가 나중에 판정하면 기한을 새로 적는다.
// - 한 건이 실패해도 다음 건으로 넘어간다(#338 리뷰). 실패한 건은 다음 차례에 다시 본다.
// 지우기는 그 함수만 한다(P-R2) — 말소 사실은 기한 없는 기록 contact.erased(사유 코드만)로 남는다. 손님 글은 이 파일이 읽지도 않는다.
import { errorCause } from '../common/error-cause';
import type { DatabaseService } from '../database.service';

export const RETENTION_HOURS = 72;
export const PURGE_PICK_LIMIT = 200;

export interface PurgeSummary { erased: number; protected: number; failed: number; /** 첫 실패의 원인(errorCause). 실패가 없으면 없다. */ cause?: string }

export class PurgeWorker {
  constructor(private readonly db: DatabaseService, private readonly now: () => Date = () => new Date()) {}

  /** 한 차례: 기한 지난 연락을 최대 PURGE_PICK_LIMIT건 지운다. 전 매장(bv_system은 처리 칸만 읽는다). */
  async runOnce(): Promise<PurgeSummary> {
    const now = this.now();
    const due = await this.db.withSystem(async (client) => (await client.query<{ shop_id: string; id: string; reason: string }>(`
      SELECT shop_id, id, CASE WHEN status IN ('received', 'transcribed', 'failed') THEN 'retention.unjudged_72h' ELSE 'retention.judged_72h' END AS reason
        FROM crm.inbound_contact
       WHERE erased_at IS NULL
         AND ((purge_due_at IS NOT NULL AND purge_due_at <= $1)
           OR (purge_due_at IS NULL AND status IN ('received', 'transcribed', 'failed') AND received_at <= $1::timestamptz - interval '${RETENTION_HOURS} hours'))
       ORDER BY coalesce(purge_due_at, received_at), id
       LIMIT ${PURGE_PICK_LIMIT}`, [now])).rows);
    const summary: PurgeSummary = { erased: 0, protected: 0, failed: 0 };
    const kept = new Map<string, string[]>();
    for (const row of due) {
      // 한 건씩 짧은 트랜잭션 — 연락 잠금이 카드에 붙이는 쪽을 오래 막지 않는다.
      let erased: boolean;
      try {
        erased = await this.db.withSystem(async (client) => (await client.query<{ erased: boolean }>(
          'SELECT crm.erase_inbound_contact($1, $2, $3) AS erased', [row.shop_id, row.id, row.reason])).rows[0]!.erased);
      } catch (error) {
        summary.failed += 1;
        summary.cause ??= errorCause(error);
        continue;
      }
      if (erased) { summary.erased += 1; continue; }
      summary.protected += 1;
      kept.set(row.shop_id, [...(kept.get(row.shop_id) ?? []), row.id]);
    }
    // 보호된 연락은 기한을 'infinity'로 둔다(카드·예약은 지워지지 않으니 보호는 풀리지 않는다). 판정 못 한 채 보호된 연락도 다시 집지 않는다.
    for (const [shopId, ids] of kept) {
      await this.db.withShop(shopId, (client) => client.query(
        "UPDATE crm.inbound_contact SET purge_due_at = 'infinity' WHERE shop_id = $1 AND id = ANY($2::uuid[]) AND erased_at IS NULL", [shopId, ids]));
    }
    return summary;
  }
}
