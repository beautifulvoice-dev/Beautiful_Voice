import type { HealthResponse } from '@bv/contracts';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppAuthController } from './app-auth/app-auth.controller';
import { CompletionDismissController } from './actions/completion-dismiss.controller';
import { AppUplinkController } from './app-uplink/app-uplink.controller';
import { RECORDING_STORE, recordingStoreFromEnv } from './app-uplink/recording-store';
import { AutoAppliedController } from './auto-applied/auto-applied.controller';
import { CompletionReadController } from './actions/completion-read.controller';
import { CompletionResolveController } from './actions/completion-resolve.controller';
import { HomeCardAcceptController } from './actions/accept/home-card-accept.controller';
import { AppointmentM1Controller } from './appointments-m1/appointment-m1.controller';
import { CustomerAppointmentController } from './appointments-m1/customer-appointment.controller';
import { CalendarBlockController } from './calendar-blocks/calendar-block.controller';
import { CalendarBlockService } from './calendar-blocks/calendar-block.service';
import { AppointmentM1Service } from './appointments-m1/appointment-m1.service';
import { ActionTraceController } from './common/action-trace.controller';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { CompletionPromotionScheduler } from './completion/promotion-scheduler';
import { ContactImportController } from './contact-imports/contact-import.controller';
import { ContactImportService } from './contact-imports/contact-import.service';
import { CustomerImportController } from './customer-imports/customer-import.controller';
import { CustomerImportService } from './customer-imports/customer-import.service';
import { CustomerController } from './customers/customer.controller';
import { CustomerMergeController } from './customers/customer-merge.controller';
import { CustomerMergeService } from './customers/customer-merge.service';
import { CustomerNoteService } from './customers/customer-notes.service';
import { CustomerService } from './customers/customer.service';
import { CustomerSmsSync } from './customers/customer-sms-sync';
import { ApiError } from './common/api-error';
import { DatabaseService } from './database.service';
import { LedgerImportController } from './ledger-import/ledger-import.controller';
import { HttpLedgerReader, LEDGER_READER } from './ledger-import/ledger-reader';
import { OwnerAuthController } from './owner-auth.controller';
import { CatalogController } from './settings/catalog.controller';
import { CatalogService } from './settings/catalog.service';
import { SettingsController } from './settings/settings.controller';
import { SettingsService } from './settings/settings.service';
import { JudgeScheduler } from './agent/judge-scheduler';
import { PurgeScheduler } from './retention/purge-scheduler';
import { SmsDispatchScheduler } from './sms/sms-dispatch-scheduler';
import { SmsTemplateController } from './sms-templates/sms-template.controller';
import { SmsTemplateService } from './sms-templates/sms-template.service';
import { WalletController } from './wallet/wallet.controller';
import { WalletService } from './wallet/wallet.service';

@Controller('api/health')
class HealthController {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** 프로세스가 떠 있는지. DB는 보지 않는다. */
  @Get()
  health(): HealthResponse {
    return { status: 'ok' };
  }

  /** 요청을 처리할 수 있는지(DB까지). 배포 헬스 체크와 감시가 본다. 까닭은 응답에 넣지 않는다(공개 주소). */
  @Get('ready')
  async ready(): Promise<HealthResponse> {
    try {
      await this.db.ping();
    } catch {
      throw new ApiError(503, 'DATABASE_UNAVAILABLE', '데이터베이스에 연결할 수 없어요.');
    }
    return { status: 'ok' };
  }
}

@Module({
  controllers: [HealthController, ActionTraceController, OwnerAuthController, AppAuthController, SettingsController, CatalogController, CustomerController, CustomerMergeController, AppointmentM1Controller, CustomerAppointmentController, CalendarBlockController, WalletController, CompletionReadController, CompletionResolveController, CompletionDismissController, AutoAppliedController, HomeCardAcceptController, SmsTemplateController, CustomerImportController, ContactImportController, LedgerImportController, AppUplinkController],
  providers: [
    DatabaseService, SettingsService, CatalogService, CustomerService, CustomerNoteService, CustomerSmsSync, CustomerMergeService, AppointmentM1Service, CalendarBlockService, WalletService, SmsTemplateService, CustomerImportService, ContactImportService,
    CompletionPromotionScheduler, SmsDispatchScheduler, JudgeScheduler, PurgeScheduler,
    { provide: LEDGER_READER, useClass: HttpLedgerReader },
    { provide: RECORDING_STORE, useFactory: () => recordingStoreFromEnv() },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
