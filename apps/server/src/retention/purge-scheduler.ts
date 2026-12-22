import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { errorCause } from '../common/error-cause';
import { DatabaseService } from '../database.service';
import { PURGE_PICK_LIMIT, PurgeWorker } from './purge-worker';

// 말소 작업자를 1분마다 돌린다. 판정 스위치(BV_AGENT_JUDGE_ENABLED)와 상관없이 켠다 — 받은 연락이 있으면 지우는 것도 돌아야 한다.
// 한 차례가 가득 찼으면(200건) 바로 한 번 더 돈다. DATABASE_SYSTEM_URL이 없으면(로컬 화면 개발) 켜지 않는다.
// ASSUMPTION: 72시간 기한보다 최대 1분 늦게 지워질 수 있다. 명세는 "72시간 뒤"이고 71시간째에는 남아 있어야 한다.
const TICK_MS = 60_000;

@Injectable()
export class PurgeScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PurgeScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;
  private worker?: PurgeWorker;

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (!process.env.DATABASE_SYSTEM_URL?.trim() || process.env.BV_RETENTION_DISABLED === 'true') return;
    this.worker = new PurgeWorker(this.db);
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
      for (let round = 0; round < 10 && !this.stopping; round += 1) {
        const { erased, protected: kept, failed, cause } = await this.worker.runOnce();
        // 실패 수만 남긴다(연락 ID·본문은 넣지 않는다). 지운 것도 보호한 것도 없으면 같은 실패를 되풀이하지 않게 멈춘다.
        if (failed > 0) this.logger.error(`Retention purge failed for ${failed} contact(s): ${cause}`);
        if (erased + kept + failed < PURGE_PICK_LIMIT || erased + kept === 0) break;
      }
    } catch (error) {
      this.logger.error(`Retention purge tick failed: ${errorCause(error)}`);
    } finally {
      this.running = false;
    }
  }
}
