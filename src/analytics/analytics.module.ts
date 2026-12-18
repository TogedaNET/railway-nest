import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ANALYTICS_CONFIG, readAnalyticsConfig } from './analytics.config';
import { AnalyticsDailyService } from './analytics-daily.service';
import { AnalyticsRunner } from './analytics-runner';
import { AnalyticsSyncService } from './analytics-sync.service';
import { MixpanelPublisher } from './mixpanel-publisher.service';

/**
 * KPI tracking in Mixpanel: the sync job (every 15 minutes), the daily job (04:00 Sofia time) and
 * the publisher, the only path to Mixpanel. The rules are database functions in the API's changelog
 * (2026/12/12-18-kpi-analytics.xml). Needs the shared PG_POOL from DatabaseModule.
 */
@Module({
  imports: [HttpModule],
  providers: [
    { provide: ANALYTICS_CONFIG, useFactory: () => readAnalyticsConfig() },
    MixpanelPublisher,
    AnalyticsRunner,
    AnalyticsSyncService,
    AnalyticsDailyService,
  ],
  exports: [AnalyticsSyncService, AnalyticsDailyService],
})
export class AnalyticsModule {}
