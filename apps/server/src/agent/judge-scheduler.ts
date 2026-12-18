import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DatabaseService } from '../database.service';
import { writeCards } from './card-writer';
import { ChatTranscriber, recordingReaderFromEnv, sttTargetFromEnv } from './chat-transcriber';
import { JudgeWorker } from './judge-worker';
import { LlmClient, llmTargetsFromEnv } from './llm-client';
import { TranscribeWorker } from './transcribe-worker';

// 판정 작업자를 10초마다 돌린다(설계 7절 "작업자가 집기 10초"). 기본은 꺼짐 — BV_AGENT_JUDGE_ENABLED=true이고 모델이 설정돼 있어야 켠다.
// ASSUMPTION: 판정 모델 ZDR(D4) 확인 전에는 합성 자료가 든 dev 매장에서만 켠다. 이 스케줄러는 그것을 막지 않는다.
// 받아쓰기(A11, D-175): 녹음 저장소(BV_RECORDING_BUCKET)와 받아쓰기 모델(BV_STT_*, 없으면 BV_LLM_*)이 있으면 같은 차례에
// TranscribeWorker를 먼저 돌려 통화를 transcribed로 넘기고, 이어서 판정한다. 둘 중 하나라도 없으면 통화는 received로 남는다.
// 집을 매장은 bv_system으로 고른다(received 글·transcribed 통화가 있는 매장). 판정·카드 쓰기는 매장마다 bv_app + RLS.
const TICK_MS = 10_000;

@Injectable()
export class JudgeScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(JudgeScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;
  private worker?: JudgeWorker;
  private transcriber?: TranscribeWorker;

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (process.env.BV_AGENT_JUDGE_ENABLED !== 'true') return;
    const llm = new LlmClient(llmTargetsFromEnv());
    if (!llm.configured || !process.env.DATABASE_SYSTEM_URL?.trim()) {
      throw new Error('Enabled agent judging requires BV_LLM_BASE_URL, BV_LLM_API_KEY, BV_LLM_MODEL and DATABASE_SYSTEM_URL');
    }
    this.worker = new JudgeWorker(this.db, llm, writeCards);
    const reader = recordingReaderFromEnv();
    const stt = sttTargetFromEnv();
    if (reader && stt) this.transcriber = new TranscribeWorker(this.db, new ChatTranscriber(stt, reader));
    else this.logger.warn('Call transcription is off: BV_RECORDING_BUCKET or the STT model is not set');
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS).unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (!this.worker || this.stopping || this.running) return;
    this.running = true;
    try {
      const shops = await this.db.withSystem(async (client) => (await client.query<{ shop_id: string }>(
        "SELECT DISTINCT shop_id FROM crm.inbound_contact WHERE status IN ('received', 'transcribed') AND erased_at IS NULL")).rows.map((r) => r.shop_id));
      for (const shopId of shops) {
        if (this.stopping) break;
        try {
          if (this.transcriber) await this.transcriber.runShop(shopId);
          await this.worker.runShop(shopId);
        } catch {
          // 매장 하나의 실패가 다른 매장을 막지 않는다. 손님 글은 로그에 넣지 않는다.
          this.logger.error('Agent judging failed for a shop');
        }
      }
    } catch {
      this.logger.error('Agent judging tick failed');
    } finally {
      this.running = false;
    }
  }
}
