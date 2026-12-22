import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { lockShopWrites } from '../common/shop-lock';
import { errorCause } from '../common/error-cause';
import { DatabaseService } from '../database.service';
import { finalizeExpiredDismissals } from '../actions/completion-dismiss.service';
import { promoteCompletionCards } from './promotion';

@Injectable()
export class CompletionPromotionScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CompletionPromotionScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (!process.env.DATABASE_SYSTEM_URL?.trim()) return;
    this.timer = setInterval(() => { void this.tick(); }, 60_000).unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.stopping || this.running) return;
    this.running = true;

    try {
      const { rows: shops } = await this.db.withSystem((client) =>
        client.query<{ id: string }>('SELECT id FROM crm.shop ORDER BY id'),
      );
      for (const { id } of shops) {
        if (this.stopping) break;
        try {
          await this.db.withSystem(async (client) => {
            await client.query("SELECT set_config('app.shop_id', $1::uuid::text, true)", [id]);
            await lockShopWrites(client, id);
            // 3초 실행 취소 기한이 지난 치우기를 먼저 확정한다(D3: 1분 틱 + API는 기한으로 즉시 판정).
            await finalizeExpiredDismissals(client, id);
            await promoteCompletionCards(client, id, new Date());
          });
        } catch (error) {
          this.logger.error(`Completion card promotion failed for shop ${id}: ${errorCause(error)}`);
        }
      }
    } catch (error) {
      this.logger.error(`Could not list shops for completion card promotion: ${errorCause(error)}`);
    } finally {
      this.running = false;
    }
  }
}
