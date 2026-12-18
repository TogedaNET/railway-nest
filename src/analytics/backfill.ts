import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DatabaseModule } from '../database/database.module';
import { PinoLoggerService } from '../logger/pino-logger.service';
import { AnalyticsDailyService } from './analytics-daily.service';
import { AnalyticsModule } from './analytics.module';
import { AnalyticsSyncService } from './analytics-sync.service';

/** Only what the import needs: no feed jobs, no Redis subscriptions, no schedule. */
@Module({ imports: [ConfigModule.forRoot(), DatabaseModule, AnalyticsModule] })
class AnalyticsBackfillModule {}

/**
 * History import: `npm run build && npm run analytics:backfill`.
 *
 * Runs the same code as the jobs, over all history: judges every ended event since launch, sends
 * every event, then every lapse. It is safe to run again (nothing is sent twice) and does not need
 * ANALYTICS_ENABLED. Point MIXPANEL_ANALYTICS_* at the test project first; events cannot be edited
 * once they are in. Run it at night.
 */
async function main() {
  const app = await NestFactory.createApplicationContext(
    AnalyticsBackfillModule,
    {
      logger: new PinoLoggerService(),
    },
  );
  try {
    const sync = await app.get(AnalyticsSyncService).sync({ backfill: true });
    console.log(`History import, events: ${sync}`);
    const daily = await app
      .get(AnalyticsDailyService)
      .daily({ backfill: true, homeCities: true });
    console.log(`History import, lapses and profiles: ${daily}`);
  } catch (err) {
    console.error('History import failed', err);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void main();
