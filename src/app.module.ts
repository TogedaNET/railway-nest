import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { FeedJobsService } from './jobs/feed.jobs';
import { HttpModule } from '@nestjs/axios';
import { RedisModule } from './redis/redis.module';
import { SesModule } from './ses/ses.module';
import { DatabaseModule } from './database/database.module';
import { AnalyticsModule } from './analytics/analytics.module';
// import { FeedTestController } from './feed-test.controller';

@Module({
  imports: [
    ConfigModule.forRoot(),
    RedisModule,
    DatabaseModule,
    SesModule,
    ScheduleModule.forRoot(),
    HttpModule,
    AnalyticsModule,
  ],
  // controllers: [FeedTestController],
  providers: [FeedJobsService],
})
export class AppModule {}
