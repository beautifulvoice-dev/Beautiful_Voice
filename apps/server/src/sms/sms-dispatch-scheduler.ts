import { normalizePhone } from '@bv/customers';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { errorCause } from '../common/error-cause';
import { DatabaseService } from '../database.service';
import { dispatchSmsForShop, type Deliver } from './sms-dispatch';
import { createSolapiSender } from './solapi-sender';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

// dev 전용: 켜져 있을 때 env에 적힌 매장 하나의 문자를 1분마다 발송한다. 다른 매장 문자는 나가지 않는다.
// 수신번호는 테스트 번호 하나로 막는다. 시연처럼 누가 연락할지 모를 때만 'any'로 그 매장의 모든 손님에게 연다.
// 비워 두면 켜지지 않는다 — 빠뜨려서 제한이 풀리는 일이 없게.
export const ANY_RECIPIENT = 'any';
@Injectable()
export class SmsDispatchScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SmsDispatchScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;
  private config?: { shopId: string; testRecipient: string | null; deliver: Deliver };

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (process.env.BV_SMS_DISPATCH_ENABLED !== 'true') return;

    const { BV_SMS_DISPATCH_SHOP_ID: shopId, BV_SMS_DISPATCH_TEST_RECIPIENT: recipient, BV_SOLAPI_API_KEY: apiKey,
      BV_SOLAPI_API_SECRET: apiSecret, BV_SOLAPI_SENDER: from, DATABASE_SYSTEM_URL: systemUrl } = process.env;
    if (!shopId || !UUID.test(shopId) || !apiKey || !apiSecret || !from || !/^\d{8,11}$/.test(from) || !systemUrl?.trim()) {
      throw new Error('Enabled SMS dispatch requires a dev shop ID, SOLAPI sender and credentials, and DATABASE_SYSTEM_URL');
    }
    let testRecipient: string | null = null;
    if (recipient === ANY_RECIPIENT) {
      this.logger.warn(`SMS dispatch is open to every customer of shop ${shopId}`);
    } else {
      const normalized = recipient ? normalizePhone(recipient) : null;
      if (!normalized?.ok || normalized.kind !== 'mobile') {
        throw new Error("Enabled dev SMS dispatch requires BV_SMS_DISPATCH_TEST_RECIPIENT to be a valid mobile number or 'any'");
      }
      testRecipient = normalized.phone;
    }

    this.config = { shopId, testRecipient, deliver: createSolapiSender({ apiKey, apiSecret, from }) };
    this.timer = setInterval(() => { void this.tick(); }, 60_000).unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (!this.config || this.stopping || this.running) return;
    this.running = true;
    const { shopId, testRecipient, deliver } = this.config;
    try {
      const result = await dispatchSmsForShop(this.db, shopId, deliver, { testRecipient, shouldContinue: () => !this.stopping });
      if (result === 'halt') this.logger.error('SMS dispatch paused after SOLAPI rejected the account or sender');
    } catch (error) {
      this.logger.error(`SMS dispatch tick failed: ${errorCause(error)}`);
    } finally {
      this.running = false;
    }
  }
}
