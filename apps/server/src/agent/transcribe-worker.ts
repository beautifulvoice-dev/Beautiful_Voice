// A11 받아쓰기 작업자 — 녹음이 붙은 통화(received + file_key)를 받아써 transcribed로 넘긴다. 판정은 판정 작업자가 한다.
// - 매장마다 동시에 2건까지(C-R1, DEC-206). 처리 중 = lease가 살아 있는 통화. 재시작해도 lease가 지나면 다시 집는다.
// - 받아쓰기는 트랜잭션 밖에서. 저장·실패 처리는 집을 때 받은 임대 값(lease_until)이 그대로일 때만 한다 — 내 임대가 끝난 뒤
//   다른 작업자가 다시 잡은 줄을 늦게 돌아온 내가 덮거나 그 임대를 지우지 않게(#325 리뷰). 전사본은 처음 한 번만 채운다(049).
// - 말소리가 없으면 ignored·call_no_speech, 말소는 첫 수신 뒤 72시간(명세 2.2절). 실패는 3분·10분·30분 뒤 다시, 3번째면 failed.
// ASSUMPTION: 통화의 시도 횟수(judge_attempts)는 받아쓰기와 판정이 함께 쓴다(합쳐 3회).
// ASSUMPTION: 녹음이 끝내 안 올라오는 통화(call_log_only)는 여기서 닫지 않는다 — 말소(A9)가 첫 수신 72시간에 지운다.
import { cleanTranscript } from '@bv/judgment/transcript';
import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { recordFlowEvent } from '../common/action-log';
import { errorCause } from '../common/error-cause';
import type { DatabaseService } from '../database.service';
import { LEASE_MS, MAX_CALL_ATTEMPTS, RETRY_DELAYS_MS } from './judge-worker';
import { TranscriberUnavailableError, type Transcriber } from './transcriber';

export const CALL_CONCURRENCY = 2;

interface CallRow { id: string; trace_id: string; file_key: string; duration_ms: number | null; judge_attempts: number; token: string }
export interface TranscribeSummary { picked: number; transcribed: number; noSpeech: number; retried: number; failed: number; lost: number }

export class TranscribeWorker {
  private readonly logger = new Logger(TranscribeWorker.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly transcriber: Transcriber,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async runShop(shopId: string): Promise<TranscribeSummary> {
    const summary: TranscribeSummary = { picked: 0, transcribed: 0, noSpeech: 0, retried: 0, failed: 0, lost: 0 };
    const rows = await this.db.withShop(shopId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('crm.call-transcribe:' || $1::uuid::text, 0))`, [shopId]);
      const now = this.now();
      const { rows: [busy] } = await client.query<{ n: number }>(`
        SELECT count(*)::int AS n FROM crm.inbound_contact
         WHERE shop_id = $1 AND channel = 'call' AND status = 'received' AND file_key IS NOT NULL AND lease_until >= $2`, [shopId, now]);
      const room = CALL_CONCURRENCY - busy!.n;
      if (room <= 0) return [];
      return (await client.query<CallRow>(`
        WITH picked AS MATERIALIZED (
          SELECT id FROM crm.inbound_contact
           WHERE shop_id = $1 AND channel = 'call' AND status = 'received' AND file_key IS NOT NULL AND erased_at IS NULL
             AND (lease_until IS NULL OR lease_until < $2) AND (next_attempt_at IS NULL OR next_attempt_at <= $2)
           ORDER BY occurred_at, id LIMIT $3 FOR UPDATE SKIP LOCKED)
        UPDATE crm.inbound_contact c SET lease_until = $2::timestamptz + interval '${LEASE_MS / 1000} seconds'
          FROM picked WHERE c.shop_id = $1 AND c.id = picked.id
        RETURNING c.id, c.trace_id, c.file_key, c.duration_ms, c.judge_attempts, c.lease_until::text AS token`, [shopId, now, room])).rows;
    });
    summary.picked = rows.length;
    // 한 건이 예상 못 한 오류를 던져도 다른 건은 끝내고, 그 건은 시도 +1로 센다(3번째 failed) — 같은 줄을 3분마다 끝없이 집지 않게(#325 리뷰).
    const results = await Promise.all(rows.map((row) => this.handle(shopId, row).catch((error: unknown) => {
      this.logger.error(`Transcribing a call failed in shop ${shopId}: ${errorCause(error)}`);
      return this.fail(shopId, row, 'unexpected');
    })));
    for (const result of results) summary[result] += 1;
    return summary;
  }

  private async handle(shopId: string, row: CallRow): Promise<'transcribed' | 'noSpeech' | 'retried' | 'failed' | 'lost'> {
    let text: string | null;
    try {
      text = (await this.transcriber.transcribe({ shopId, contactId: row.id, fileKey: row.file_key, durationMs: row.duration_ms })).text;
    } catch (error) {
      if (!(error instanceof TranscriberUnavailableError)) throw error;
      return this.fail(shopId, row, error.code);
    }
    const cleaned = text === null ? null : cleanTranscript(text);
    return this.db.withShop(shopId, async (client) => {
      const now = this.now();
      const { rowCount } = await client.query(`
        UPDATE crm.inbound_contact
           SET transcript = coalesce($3, transcript), status = CASE WHEN $3::text IS NULL THEN 'ignored' ELSE 'transcribed' END,
               filter_reason = CASE WHEN $3::text IS NULL THEN 'call_no_speech' END,
               judged_at = CASE WHEN $3::text IS NULL THEN $4::timestamptz END,
               purge_due_at = CASE WHEN $3::text IS NULL THEN received_at + interval '72 hours' END,
               lease_until = NULL, next_attempt_at = NULL
         WHERE shop_id = $1 AND id = $2 AND status = 'received' AND erased_at IS NULL AND lease_until = $5::timestamptz`,
      [shopId, row.id, cleaned, now, row.token]);
      if (rowCount !== 1) return 'lost' as const;
      if (cleaned !== null) return 'transcribed' as const;
      await this.log(client, shopId, row, 'no_card', 'call_no_speech');
      return 'noSpeech' as const;
    });
  }

  private fail(shopId: string, row: CallRow, code: string): Promise<'retried' | 'failed' | 'lost'> {
    return this.db.withShop(shopId, async (client) => {
      const attempts = row.judge_attempts + 1;
      const last = attempts >= MAX_CALL_ATTEMPTS;
      const { rowCount } = await client.query(`
        UPDATE crm.inbound_contact SET judge_attempts = $3, lease_until = NULL, next_attempt_at = $4,
               status = CASE WHEN $5 THEN 'failed' ELSE status END
         WHERE shop_id = $1 AND id = $2 AND status = 'received' AND erased_at IS NULL AND lease_until = $6::timestamptz`,
      [shopId, row.id, attempts, last ? null : new Date(this.now().getTime() + RETRY_DELAYS_MS[attempts - 1]!), last, row.token]);
      if (rowCount !== 1) return 'lost' as const;
      await this.log(client, shopId, row, 'failed', code === 'missing_api_key' ? 'judge_unavailable' : `transcribe_${code}`);
      return last ? 'failed' as const : 'retried' as const;
    });
  }

  private log(client: PoolClient, shopId: string, row: CallRow,
    resultCode: 'no_card' | 'failed', reasonCode: string): Promise<string> {
    return recordFlowEvent(client, shopId, row.trace_id, { eventType: 'judgment.completed', resultCode }, {
      actor: 'agent', channel: 'call', contactId: row.id, target: { kind: 'contact', id: row.id }, reasonCode,
    });
  }
}
