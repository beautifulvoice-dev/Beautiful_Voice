import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { lockShopWrites } from '../common/shop-lock';
import { DatabaseService } from '../database.service';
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
    const now = new Date();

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
            await promoteCompletionCards(client, id, now);
          });
        } catch {
          this.logger.error(`Completion card promotion failed for shop ${id}`);
        }
      }
    } catch {
      this.logger.error('Could not list shops for completion card promotion');
    } finally {
      this.running = false;
    }
  }
}
