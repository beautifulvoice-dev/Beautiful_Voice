import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DatabaseService } from '../database.service';
import { ApiError } from './api-error';
import { JsonRepresentation } from './json-representation';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const digest = (token: string) => createHash('sha256').update(token).digest();

interface TraceEvent {
  event_id: string;
  causation_id: string | null;
  event_type: string;
  result_code: string;
  recorded_at: Date;
  // B8 문맥. 이름·번호·원문은 없다(참조·코드만).
  actor: string | null;
  channel: string | null;
  target_kind: string | null;
  target_id: string | null;
  contact_id: string | null;
  /** 전후 참조는 종류·ID·버전만 있어(DB CHECK) 운영 조회에 그대로 준다. */
  before_ref: { kind: string; id: string; version?: number } | null;
  after_ref: { kind: string; id: string; version?: number } | null;
  reason_code: string | null;
  rule_version: string | null;
  elapsed_ms: number | null;
}

@Controller('api/ops/logs')
export class ActionTraceController {
  constructor(private readonly db: DatabaseService) {}

  // 공통 응답을 고르면 data는 events만 — trace_id는 요청 주소에 이미 있다(api-rules R4). 고르지 않으면 지금 모양 그대로다.
  @Get()
  @Header('Cache-Control', 'no-store')
  @JsonRepresentation(({ events }: { events: unknown[] }) => ({ events }))
  async trace(@Req() request: IncomingMessage, @Query('tool') tool: unknown,
    @Query('shop_id') shopId: unknown, @Query('trace_id') traceId: unknown) {
    // Dedicated service credential for ops tooling. The owner session grants no ops access.
    const expected = process.env.BV_OPS_LOG_TOKEN;
    if (!expected || expected.length < 32 || !process.env.DATABASE_SUPERVISION_URL?.trim()) {
      throw new ApiError(503, 'OPS_LOG_UNAVAILABLE', '운영 로그를 사용할 수 없어요.');
    }
    const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!bearer || (request.headersDistinct?.authorization?.length ?? 0) > 1 ||
        !timingSafeEqual(digest(bearer), digest(expected))) {
      throw new ApiError(401, 'UNAUTHENTICATED', '운영 도구 인증이 필요해요.');
    }
    if (tool !== 'trace' || typeof shopId !== 'string' || !UUID.test(shopId) ||
        typeof traceId !== 'string' || !UUID.test(traceId)) {
      throw new ApiError(422, 'VALIDATION_FAILED', '도구 이름과 매장·추적 ID를 확인해 주세요.');
    }

    const events = await this.db.withSupervisor(async (client) => {
      await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [shopId]);
      const { rows } = await client.query<TraceEvent>(`
        SELECT id AS event_id, causation_id, event_type, result_code, recorded_at, actor, channel,
               target_kind, target_id, contact_id, before_ref, after_ref, reason_code, rule_version, elapsed_ms
        FROM crm.action_logs WHERE shop_id = $1 AND trace_id = $2 AND event_type <> 'ops.log_query'
          AND recorded_at >= transaction_timestamp() - interval '90 days'
        ORDER BY recorded_at, id`, [shopId, traceId]);
      // No event means the trace may be absent, expired or in another shop. Log only for an existing shop.
      await client.query(`
        INSERT INTO crm.action_logs (shop_id, trace_id, event_type, result_code)
        SELECT id, $2, 'ops.log_query', $3 FROM crm.shop WHERE id = $1`,
      [shopId, traceId, rows.length ? 'found' : 'not_found']);
      return rows;
    });
    if (events.length === 0) throw new ApiError(404, 'NOT_FOUND', '추적 기록을 찾을 수 없어요.');
    const visible = new Set(events.map(({ event_id }) => event_id));
    return { trace_id: traceId.toLowerCase(), events: events.map((event) => ({
      ...event, causation_id: event.causation_id && visible.has(event.causation_id) ? event.causation_id : null,
    })) };
  }
}
