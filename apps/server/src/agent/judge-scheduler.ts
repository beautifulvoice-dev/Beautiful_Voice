import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { errorCause } from '../common/error-cause';
import { DatabaseService } from '../database.service';
import { expireCards, HOME_KINDS } from './card-expirer';
import { writeCards } from './card-writer';
import { NaverWorker } from './naver-worker';
import { ChatTranscriber, recordingReaderFromEnv, sttTargetFromEnv } from './chat-transcriber';
import { relayNumberFromEnv } from './context-loader';
import { JudgeWorker } from './judge-worker';
import { LlmClient, llmTargetsFromEnv } from './llm-client';
import { TranscribeWorker } from './transcribe-worker';

// 판정 작업자를 10초마다 돌린다(설계 7절 "작업자가 집기 10초"). 기본은 꺼짐 — BV_AGENT_JUDGE_ENABLED=true이고 모델이 설정돼 있어야 켠다.
// D-185(D-175·D-183 번복): ZDR 확인 대기 없이 실제 매장 녹음·문자도 판정·받아쓰기 공급자에 보낸다 — 기본은 모든 매장.
// BV_AGENT_JUDGE_SHOP_IDS(쉼표로 나눈 매장 id)를 주면 그 매장만으로 좁힌다(시험·점검용). 목록 밖 매장의 글은 received로 남고
// (72시간 뒤 말소), 만료는 모든 매장에 돈다.
// 받아쓰기(A11): 녹음 저장소(BV_RECORDING_BUCKET)와 받아쓰기 모델(BV_STT_*, 셋 다 비면 BV_LLM_*)이 있으면 같은 차례에
// TranscribeWorker를 먼저 돌려 통화를 transcribed로 넘기고, 이어서 판정한다. 둘 중 하나라도 없으면 통화는 received로 남는다.
// 받아쓰기는 판정을 켠 서버에서만, 판정과 같은 매장 목록 안에서 돈다 — 녹음도 공급자에게 가므로 판정보다 넓게 보내지 않는다(#346 리뷰).
// 같은 차례에 만료 시각이 지난 대기 카드를 먼저 닫는다(card-expirer).
// 판정을 꺼 둔 서버에서도 만료는 돈다 — DATABASE_SYSTEM_URL만 있으면 만료만 10초마다 본다(완료 카드 승격 스케줄러와 같은 조건, #326 리뷰).
// 집을 매장은 bv_system으로 고른다(received 글·transcribed 통화가 있거나 만료할 카드가 있는 매장). 판정·카드 쓰기는 매장마다 bv_app + RLS.
// 규칙만 쓰는 일(만료·네이버)과 모델을 부르는 일(받아쓰기·판정)을 나눈다. 모델 답은 한 건에 수십 초가 걸릴 수 있어서,
// 한 매장의 느린 답이 다른 매장이나 네이버 취소를 막지 않게 판정은 매장마다 따로 돌리고 차례(tick)는 기다리지 않는다.
// 같은 매장의 판정이 겹치지는 않는다 — 앞 판정이 끝나야 다음 차례에 다시 시작한다(만료가 판정 중인 매장을 미루는 규칙 #326도 그대로).
const TICK_MS = 10_000;
/** 동시에 판정하는 매장 수. 모델 동시 호출은 최대 이 수 × CONTACT_CONCURRENCY(판정) 또는 CALL_CONCURRENCY(받아쓰기). */
export const JUDGE_SHOP_CONCURRENCY = 3;

/**
 * 판정할 매장 범위(D-185). null = 모든 매장(기본 — 목록이 비었거나 BV_AGENT_JUDGE_ALL_SHOPS=true).
 * 목록에 UUID가 아닌 값이 있으면 던진다 — 오타로 엉뚱한 범위가 되지 않게.
 */
export function judgeShopsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | null {
  if (env.BV_AGENT_JUDGE_ALL_SHOPS === 'true') return null;
  const ids = (env.BV_AGENT_JUDGE_SHOP_IDS ?? '').split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
  if (ids.length === 0) return null;
  if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) {
    throw new Error('BV_AGENT_JUDGE_SHOP_IDS must be comma-separated shop UUIDs (empty = all shops, D-185)');
  }
  return new Set(ids);
}

@Injectable()
export class JudgeScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JudgeScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;
  private worker?: JudgeWorker;
  private naver?: NaverWorker;
  private transcriber?: TranscribeWorker;
  private judgeShops: ReadonlySet<string> | null = null;
  private readonly judging = new Set<string>();
  /** 매장마다 마지막으로 판정을 시작한 순번. 오래 기다린 매장부터 시작해 바쁜 매장이 자리를 독차지하지 않게 한다. */
  private readonly judgedAt = new Map<string, number>();
  private judgeSeq = 0;

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (process.env.BV_AGENT_JUDGE_ENABLED === 'true') {
      const llm = new LlmClient(llmTargetsFromEnv());
      if (!llm.configured || !process.env.DATABASE_SYSTEM_URL?.trim()) {
        throw new Error('Enabled agent judging requires BV_LLM_BASE_URL, BV_LLM_API_KEY, BV_LLM_MODEL and DATABASE_SYSTEM_URL');
      }
      this.judgeShops = judgeShopsFromEnv();
      if (!relayNumberFromEnv()) this.logger.warn('BV_SOLAPI_SENDER is not set: texts relayed from the shop sender number are judged as ordinary customers');
      this.worker = new JudgeWorker(this.db, llm, writeCards);
      // ASSUMPTION: 네이버 알림(모델 안 씀)도 같은 스위치로 켠다. 따로 켜야 하면 스위치를 나눈다.
      this.naver = new NaverWorker(this.db);
      const reader = recordingReaderFromEnv();
      const stt = sttTargetFromEnv();
      if (reader && stt) this.transcriber = new TranscribeWorker(this.db, new ChatTranscriber(stt, reader));
      else this.logger.warn('Call transcription is off: BV_RECORDING_BUCKET or the STT model is not set');
    } else if (!process.env.DATABASE_SYSTEM_URL?.trim()) {
      return; // 만료할 매장을 고르려면 bv_system이 있어야 한다.
    }
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS).unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearInterval(this.timer);
  }

  /** 판정·받아쓰기를 돌릴 매장인지. null = 모든 매장(기본, D-185). */
  private inJudgeScope(shopId: string): boolean {
    return this.judgeShops === null || this.judgeShops.has(shopId);
  }

  private async tick(): Promise<void> {
    if (this.stopping || this.running) return;
    this.running = true;
    try {
      // expireCards가 닫는 홈 네 종류만 본다 — 만료 지난 완료·지갑 카드만 있는 매장을 10초마다 고르지 않게(#326 리뷰).
      const kinds = HOME_KINDS.map((k) => `'${k}'`).join(', ');
      const expiring = `SELECT shop_id FROM crm.action_cards WHERE status = 'pending' AND expires_at <= clock_timestamp() AND kind IN (${kinds})`;
      const shops = await this.db.withSystem(async (client) => (await client.query<{ shop_id: string }>(this.worker
        ? `SELECT shop_id FROM crm.inbound_contact WHERE status IN ('received', 'transcribed') AND erased_at IS NULL UNION ${expiring}`
        : expiring)).rows.map((r) => r.shop_id));
      for (const shopId of shops) {
        if (this.stopping) break;
        try {
          await expireCards(this.db, shopId);
          // 네이버 알림은 모델을 부르지 않아 공급자로 나가는 자료가 없다 — 판정 매장 목록과 상관없이 돈다.
          await this.naver?.runShop(shopId);
        } catch (error) {
          // 매장 하나의 실패가 다른 매장을 막지 않는다. 손님 글은 로그에 넣지 않는다.
          this.logger.error(`Card expiry or Naver rules failed for shop ${shopId}: ${errorCause(error)}`);
        }
      }
      this.startJudging(shops);
    } catch (error) {
      this.logger.error(`Agent tick failed: ${errorCause(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** 빈 자리만큼 매장 판정을 시작한다(기다리지 않음). 받아쓰기·판정 모두 같은 매장 범위 안에서만(D-185). */
  private startJudging(shops: readonly string[]): void {
    if (!this.worker || this.stopping) return;
    const waiting = shops.filter((id) => this.inJudgeScope(id) && !this.judging.has(id))
      .sort((a, b) => (this.judgedAt.get(a) ?? 0) - (this.judgedAt.get(b) ?? 0));
    for (const shopId of waiting.slice(0, Math.max(0, JUDGE_SHOP_CONCURRENCY - this.judging.size))) {
      this.judging.add(shopId);
      this.judgedAt.set(shopId, this.judgeSeq += 1);
      void this.judgeShop(shopId).finally(() => this.judging.delete(shopId));
    }
  }

  private async judgeShop(shopId: string): Promise<void> {
    // 받아쓰기가 실패해도 글 판정은 한다.
    for (const worker of [this.transcriber, this.worker]) {
      try {
        await worker?.runShop(shopId);
      } catch (error) {
        this.logger.error(`Agent judging failed for shop ${shopId}: ${errorCause(error)}`);
      }
    }
  }
}
