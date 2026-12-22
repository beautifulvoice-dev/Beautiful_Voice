// A4 판정 작업자 — 받은 글 줄을 집어 선별 → 맥락 → 모델 1회 → 결과 저장까지(에이전트 설계 10-1절 A3·A4).
// - 집기: 매장마다 received 글(문자·카톡·톡톡)을 25건씩 lease_until(3분)로 잡는다. 기한이 지난 줄은 다시 집는다.
//   네이버 알림은 네이버 규칙(A8)이 집는다. 통화는 받아쓰기 작업자(A11)가 transcribed로 넘긴 뒤 여기서 같은 맥락으로 판정한다.
//   통화는 글 선별 규칙을 거치지 않고, 번호 없는 통화는 판정만 하고 context·call_withheld_or_unmatched로 닫는다(명세 2.2절).
//   ASSUMPTION: 통화도 글 판정 지시문(TEXT_RULE_VERSION)으로 판정한다 — 앞 연락·대기 카드를 함께 봐야 해서(T-03). 통화 평가는 4-1에서 다시 잰다.
// - 카카오 1:1은 먼저 같은 방 말풍선을 묶는다(마지막 뒤 30초·첫 수신부터 60초, I-10). 닫힌 묶음은 bundle_id(대표 = 첫 말풍선)를
//   DB에 남겨 재시작해도 겹치지 않고, 대표만 집어 판정 한 번. 나머지 말풍선은 대표와 같은 상태로 닫히고 같은 카드에 붙는다.
//   ASSUMPTION: 같은 방 = 같은 번호, 번호가 없으면 같은 표시 이름. 원장이 보낸 카톡(outbound)은 묶지 않는다.
// - 모델 호출은 트랜잭션 밖에서 끝낸다. 저장할 때 잡은 줄인지 다시 보고, 다른 작업자가 가져갔으면 버린다.
// - 실패(공급자·형식)는 "예약 무관"으로 닫지 않는다(AC-AGT-8). 3분·10분·30분·2시간·6시간 뒤 다시, 5번째 실패면 failed(DEC-203).
// - 판정 결과는 inbound_contact.structured에 둔다. 카드를 만들지 맥락으로 둘지는 route(카드 길 정하기, A6)가 같은 트랜잭션에서 정한다.
// - 기록에는 사유 코드·판·시간만. 손님 글은 넣지 않는다.
import type { JudgmentResult } from '@bv/contracts/judgment';
import { readyKakaoBundles } from '@bv/judgment/bundle';
import { screenContact, type ScreeningFilterReason } from '@bv/judgment/screening';
import { buildTextJudgmentRequest, readTextJudgmentAnswer, resolveRefersTo, type ResolvedAction, type TextJudgmentRequest } from '@bv/judgment/text';
import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { recordFlowEvent } from '../common/action-log';
import { errorCause } from '../common/error-cause';
import { lockShopWrites } from '../common/shop-lock';
import type { DatabaseService } from '../database.service';
import { loadContext, type LoadedContact } from './context-loader';
import { LlmUnavailableError, type LlmAnswer, type LlmClient } from './llm-client';

export const PICK_LIMIT = 25;
/** 한 매장에서 동시에 판정하는 상대 수. 같은 상대의 연락은 받은 순서대로 하나씩 — 앞 연락이 만든 카드를 뒤 연락이 봐야 한다. */
export const CONTACT_CONCURRENCY = 2;
export const LEASE_MS = 3 * 60_000;
export const MAX_TEXT_ATTEMPTS = 5;
/** 통화는 받아쓰기와 판정을 합쳐 3회(DEC-203). */
export const MAX_CALL_ATTEMPTS = 3;

/** 집은 줄과 그때 받은 임대 값(lease_until 글자). 저장·실패 처리는 이 값이 그대로일 때만 한다(#325 리뷰). */
export interface Lease { id: string; token: string }
/** 몇 번째 실패 뒤 얼마 있다 다시 하나(DEC-203). */
export const RETRY_DELAYS_MS = [3, 10, 30, 120, 360].map((min) => min * 60_000);
const HOUR = 3_600_000;
/** 받는 즉시 지우는 사유(명세 2.2절). 나머지는 판정 뒤 72시간. */
const PURGE_NOW: readonly ScreeningFilterReason[] = ['kakao_group'];

export interface JudgedContact {
  contact: LoadedContact;
  result: JudgmentResult;
  actions: ResolvedAction[];
  request: TextJudgmentRequest;
  /** 통화면 받아쓴 글. */
  callText?: string | null;
  /**
   * 카드 사건을 남기기 직전에 부른다 — 판정 사건(judgment.completed)을 먼저 남겨 기록이 받음 → 판정 → 카드 순서로 읽힌다(A10 L-R2).
   * 두 번 불러도 한 번만 남는다. 부르지 않은 길(카드 사건 없음)은 작업자가 끝에 남긴다.
   */
  recordJudgment?: () => Promise<void>;
}

/** 카드 길 정하기(A6). 같은 매장 트랜잭션 안에서 카드를 만들거나 고치고, 연락의 마지막 상태를 돌려준다. */
export type RouteJudged = (client: PoolClient, shopId: string, judged: JudgedContact) =>
  Promise<{ status: 'structured' | 'context' | 'ignored'; filterReason: 'judged_non_booking' | 'call_withheld_or_unmatched' | null }>;

export interface RunSummary { picked: number; judged: number; closed: number; retried: number; failed: number; lost: number }

export class JudgeWorker {
  private readonly logger = new Logger(JudgeWorker.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly llm: LlmClient,
    private readonly route: RouteJudged,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async runShop(shopId: string): Promise<RunSummary> {
    const summary: RunSummary = { picked: 0, judged: 0, closed: 0, retried: 0, failed: 0, lost: 0 };
    await this.bundleKakao(shopId);
    const picked = await this.db.withShop(shopId, async (client) => (await client.query<Lease & { party: string; occurred_at: Date }>(`
      WITH picked AS MATERIALIZED (
        SELECT id FROM crm.inbound_contact
         WHERE shop_id = $1 AND erased_at IS NULL
           AND ((status = 'received' AND channel IN ('sms', 'kakao', 'naver_talktalk')) OR (status = 'transcribed' AND channel = 'call'))
           -- 첫 수신 뒤 72시간이 지난 글은 말소 대상이다 — 지워지기 전이라도 모델에 보내지 않는다(AC-PRV-4).
           AND received_at > $2::timestamptz - interval '72 hours'
           AND (lease_until IS NULL OR lease_until < $2) AND (next_attempt_at IS NULL OR next_attempt_at <= $2)
           AND (channel <> 'kakao' OR direction = 'outbound' OR bundle_id = id)
         ORDER BY occurred_at, id LIMIT ${PICK_LIMIT} FOR UPDATE SKIP LOCKED)
      UPDATE crm.inbound_contact c SET lease_until = $2::timestamptz + interval '${LEASE_MS / 1000} seconds'
        FROM picked WHERE c.shop_id = $1 AND c.id = picked.id
      RETURNING c.id, c.lease_until::text AS token, c.occurred_at,
        coalesce('phone:' || nullif(c.counterpart_phone, ''), 'label:' || c.sender_label, 'id:' || c.id) AS party`, [shopId, this.now()])).rows);
    summary.picked = picked.length;
    // UPDATE … RETURNING은 순서를 지키지 않으므로 받은 순서로 다시 세운 뒤 상대마다 묶는다.
    picked.sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime() || (a.id < b.id ? -1 : 1));
    const byParty = new Map<string, Lease[]>();
    for (const row of picked) byParty.set(row.party, [...(byParty.get(row.party) ?? []), { id: row.id, token: row.token }]);
    const parties = [...byParty.values()];
    let next = 0;
    const lanes = await Promise.allSettled(Array.from({ length: Math.min(CONTACT_CONCURRENCY, parties.length) }, async () => {
      while (next < parties.length) {
        for (const lease of parties[next++]!) {
          const result = await this.handleSafely(shopId, lease);
          summary[result] += 1;
        }
      }
    }));
    // 실패를 적는 것마저 실패하면(DB 끊김) 알린다. 모든 갈래가 끝난 뒤라 이 매장의 판정이 뒤에서 계속 돌지 않는다.
    const broken = lanes.find((lane) => lane.status === 'rejected');
    if (broken) throw broken.reason;
    return summary;
  }

  /** 예상 못 한 오류(빈 글로 요청을 못 만듦 등)도 이 줄만 다시 시도로 돌린다 — 매장 판정이 멈추지 않게(#321 리뷰). */
  private async handleSafely(shopId: string, lease: Lease) {
    try {
      return await this.handle(shopId, lease);
    } catch (error) {
      this.logger.error(`Judging a contact failed in shop ${shopId}: ${errorCause(error)}`);
      return this.failById(shopId, lease, 'unexpected');
    }
  }

  /** 닫힌 카카오 묶음에 bundle_id를 단다. 매장마다 한 작업자만(잠금) — 방 하나가 두 묶음으로 갈리지 않게. */
  private async bundleKakao(shopId: string): Promise<void> {
    await this.db.withShop(shopId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('crm.kakao-bundle:' || $1::uuid::text, 0))`, [shopId]);
      const { rows } = await client.query<{ id: string; occurred_at: Date; room: string }>(`
        SELECT id, occurred_at, coalesce('phone:' || nullif(counterpart_phone, ''), 'label:' || sender_label, 'id:' || id) AS room
          FROM crm.inbound_contact
         WHERE shop_id = $1 AND channel = 'kakao' AND direction = 'inbound' AND status = 'received' AND bundle_id IS NULL AND erased_at IS NULL`, [shopId]);
      const rooms = new Map<string, { id: string; occurredAt: Date }[]>();
      for (const r of rows) rooms.set(r.room, [...(rooms.get(r.room) ?? []), { id: r.id, occurredAt: r.occurred_at }]);
      for (const bubbles of rooms.values()) {
        for (const bundle of readyKakaoBundles(bubbles, this.now())) {
          await client.query('UPDATE crm.inbound_contact SET bundle_id = $2 WHERE shop_id = $1 AND id = ANY($3::uuid[]) AND bundle_id IS NULL',
            [shopId, bundle.leadId, bundle.memberIds]);
        }
      }
    });
  }

  private async handle(shopId: string, lease: Lease): Promise<'judged' | 'closed' | 'retried' | 'failed' | 'lost'> {
    const contactId = lease.id;
    const prepared = await this.db.withShop(shopId, async (client) => {
      // 25건을 차례로 처리하므로 집을 때 잡은 3분이 뒤쪽 줄에서는 모자랄 수 있다. 이 줄을 시작할 때 다시 3분을 잡는다(#321 리뷰).
      if (!await this.renewLease(client, shopId, lease)) return 'lost' as const;
      const loaded = await loadContext(client, shopId, contactId);
      if (!loaded) return null;
      // 공백·줄바꿈만 있는 글은 판정할 것이 없다. 모델에 보내지 않고 닫는다(앱 업로드는 길이 0만 막는다, #321 리뷰).
      // ASSUMPTION: 거름 사유 목록(056)에 빈 글 전용 코드가 없어 DB 동결 중에는 낱말 관문과 같은 keyword_gate_no_llm으로 닫는다.
      // 통화(screening null)는 받아쓰기가 말소리 없음을 먼저 거른다.
      const screened = loaded.screening === null ? null
        : loaded.bundle.current.text.trim() === '' ? { action: 'close', status: 'ignored', filterReason: 'keyword_gate_no_llm' } as const
          : screenContact(loaded.screening);
      if (screened?.action === 'close') {
        const now = this.now();
        const purge = PURGE_NOW.includes(screened.filterReason) ? now : new Date(now.getTime() + 72 * HOUR);
        if (!await this.finish(client, shopId, contactId, { status: screened.status, filterReason: screened.filterReason, purgeDueAt: purge })) return 'lost' as const;
        await this.log(client, shopId, loaded.contact, 'no_card', screened.filterReason);
        return 'closed' as const;
      }
      // naver_rules는 이 작업자가 집지 않는다(네이버 채널을 빼고 집음).
      return { loaded, request: buildTextJudgmentRequest(loaded.bundle) };
    });
    if (prepared === null) return 'lost';
    if (prepared === 'closed' || prepared === 'lost') return prepared;

    const { loaded, request } = prepared;
    let answer: LlmAnswer;
    try {
      answer = await this.llm.complete(request);
    } catch (error) {
      if (!(error instanceof LlmUnavailableError)) throw error;
      return this.fail(shopId, loaded.contact, error.code, lease);
    }
    const parsed = readTextJudgmentAnswer(answer.text, request);
    if (!parsed.ok) return this.fail(shopId, loaded.contact, 'format_invalid', lease);

    const actions = resolveRefersTo(parsed.value, request.openItemMap);
    // 카드 쓰기(route)가 던지면 이 줄만 다시 시도로 돌린다 — 매장 전체가 멈추지 않게(#321 리뷰). 저장은 통째로 되돌려진다.
    try {
      return await this.db.withShop(shopId, async (client) => {
        // 다른 쓰기(카드 수락·손 입력·앱 업로드)와 같은 순서로 잡는다: 매장 쓰기 잠금 → 연락 줄 → 카드 쓰기(#322 리뷰).
        await lockShopWrites(client, shopId);
        if (!await this.stillLeased(client, shopId, lease)) return 'lost' as const;
        const structured = {
          ruleVersion: request.ruleVersion, judgment: parsed.value,
          summary: parsed.value.actions.length > 0 ? parsed.value.actions.map((a) => a.summary).join(' / ') : null,
          contextIds: [...new Set([...request.contextIds, ...loaded.contact.bundleIds])], openItemMap: request.openItemMap,
          model: { name: answer.model, fallback: answer.fallback, latencyMs: answer.latencyMs, inputTokens: answer.inputTokens, outputTokens: answer.outputTokens },
        };
        await client.query('UPDATE crm.inbound_contact SET structured = $3 WHERE shop_id = $1 AND id = $2', [shopId, contactId, structured]);
        let logged = false;
        const recordJudgment = async (resultCode: 'card' | 'no_card' = 'card', reasonCode: string | null = null) => {
          if (logged) return;
          logged = true;
          await this.log(client, shopId, loaded.contact, resultCode, reasonCode, request.ruleVersion, answer.latencyMs);
        };
        const routed = loaded.contact.channel === 'call' && !loaded.contact.hasPhone
          ? { status: 'context' as const, filterReason: 'call_withheld_or_unmatched' as const }
          : await this.route(client, shopId, { contact: loaded.contact, result: parsed.value, actions, request,
              callText: loaded.contact.channel === 'call' ? loaded.bundle.current.text : null, recordJudgment: () => recordJudgment() });
        // 묶음의 나머지 말풍선도 대표가 붙은 대기 카드에 근거로 붙인다(붙은 연락은 말소되지 않는다, 058).
        for (const memberId of loaded.contact.bundleIds.filter((id) => id !== contactId)) {
          await client.query(`
            UPDATE crm.action_cards SET contact_ids = contact_ids || $3::uuid
             WHERE shop_id = $1 AND status = 'pending' AND $2 = ANY(contact_ids) AND NOT ($3 = ANY(contact_ids))`, [shopId, contactId, memberId]);
        }
        const purge = routed.status === 'structured' ? null : new Date(this.now().getTime() + 72 * HOUR);
        await this.finish(client, shopId, contactId, { status: routed.status, filterReason: routed.filterReason, purgeDueAt: purge });
        await recordJudgment(routed.status === 'structured' ? 'card' : 'no_card', routed.filterReason);
        return 'judged' as const;
      });
    } catch (error) {
      this.logger.error(`Writing a judged card failed in shop ${shopId}: ${errorCause(error)}`);
      return this.fail(shopId, loaded.contact, 'route_error', lease);
    }
  }

  private async fail(shopId: string, contact: LoadedContact, code: string, lease: Lease): Promise<'retried' | 'failed' | 'lost'> {
    return this.db.withShop(shopId, async (client) => {
      if (!await this.stillLeased(client, shopId, lease)) return 'lost' as const;
      const attempts = contact.judgeAttempts + 1;
      const last = attempts >= (contact.channel === 'call' ? MAX_CALL_ATTEMPTS : MAX_TEXT_ATTEMPTS);
      await client.query(`
        UPDATE crm.inbound_contact SET judge_attempts = $3, lease_until = NULL, next_attempt_at = $4,
               status = CASE WHEN $5 THEN 'failed' ELSE status END
         WHERE shop_id = $1 AND (id = $2 OR bundle_id = $2) AND status IN ('received', 'transcribed')`,
      [shopId, contact.id, attempts, last ? null : new Date(this.now().getTime() + RETRY_DELAYS_MS[attempts - 1]!), last]);
      await this.log(client, shopId, contact, 'failed', code === 'missing_api_key' ? 'judge_unavailable' : `judge_${code}`);
      return last ? 'failed' as const : 'retried' as const;
    });
  }

  /** handle()이 어디서 던졌든 연락 줄만 다시 읽어 실패로 센다. 이미 끝났거나 남이 가져갔으면 lost. */
  private async failById(shopId: string, lease: Lease, code: string): Promise<'retried' | 'failed' | 'lost'> {
    const contact = await this.db.withShop(shopId, async (client) => (await client.query<LoadedContact>(`
      SELECT id, trace_id AS "traceId", channel, direction, occurred_at AS "occurredAt", judge_attempts AS "judgeAttempts"
        FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2`, [shopId, lease.id])).rows[0]);
    return contact ? this.fail(shopId, contact, code, lease) : 'lost';
  }

  /** 내가 잡은 임대(집을 때 받은 lease_until 그대로)일 때만 3분 늘린다. 새 값을 lease에 적어 뒤 저장도 그 값으로 본다. */
  private async renewLease(client: PoolClient, shopId: string, lease: Lease): Promise<boolean> {
    const { rows: [renewed] } = await client.query<{ token: string }>(`
      UPDATE crm.inbound_contact SET lease_until = $4::timestamptz + interval '${LEASE_MS / 1000} seconds'
       WHERE shop_id = $1 AND id = $2 AND status IN ('received', 'transcribed') AND erased_at IS NULL AND lease_until = $3::timestamptz AND lease_until >= $4
      RETURNING lease_until::text AS token`, [shopId, lease.id, lease.token, this.now()]);
    if (!renewed) return false;
    lease.token = renewed.token;
    return true;
  }

  /**
   * 저장 직전에 아직 내 임대인지 본다. 살아 있는지만 보면, 내 임대가 끝난 뒤 다른 작업자가 다시 잡은 줄을
   * 늦게 돌아온 내가 덮을 수 있다(#325 리뷰). 그래서 집을 때(또는 마지막으로 늘릴 때) 받은 값과 같아야 한다.
   */
  private async stillLeased(client: PoolClient, shopId: string, lease: Lease): Promise<boolean> {
    const { rowCount } = await client.query(`
      SELECT 1 FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2 AND status IN ('received', 'transcribed') AND erased_at IS NULL
         AND received_at > $4::timestamptz - interval '72 hours' AND lease_until = $3::timestamptz FOR UPDATE`, [shopId, lease.id, lease.token, this.now()]);
    return rowCount === 1;
  }

  private async finish(client: PoolClient, shopId: string, contactId: string,
    end: { status: string; filterReason: string | null; purgeDueAt: Date | null }): Promise<boolean> {
    const { rowCount } = await client.query(`
      UPDATE crm.inbound_contact SET status = $3, filter_reason = $4, judged_at = $5, purge_due_at = $6, lease_until = NULL, next_attempt_at = NULL
       WHERE shop_id = $1 AND (id = $2 OR bundle_id = $2) AND status IN ('received', 'transcribed') AND erased_at IS NULL`,
    [shopId, contactId, end.status, end.filterReason, this.now(), end.purgeDueAt]);
    return (rowCount ?? 0) >= 1;
  }

  private log(client: PoolClient, shopId: string, contact: LoadedContact, resultCode: 'card' | 'no_card' | 'failed',
    reasonCode: string | null, ruleVersion?: string, elapsedMs?: number): Promise<string> {
    return recordFlowEvent(client, shopId, contact.traceId, { eventType: 'judgment.completed', resultCode }, {
      actor: 'agent', channel: contact.channel, contactId: contact.id, target: { kind: 'contact', id: contact.id },
      reasonCode: reasonCode ?? undefined, ruleVersion, elapsedMs,
    });
  }
}
