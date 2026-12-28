import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

export const PG_POOL = 'PG_POOL';

/**
 * One Postgres pool for the whole service, shared by the feed jobs, the Redis event handlers and the
 * analytics jobs. The database is the API's production database, so the size is capped explicitly
 * (PG_POOL_MAX, default 10, the pg default the pool used before) and idle connections are closed.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () =>
        new Pool({
          host: process.env.POSTGRESHOST,
          port: +process.env.POSTGRESPORT,
          user: process.env.POSTGRESUSER,
          password: process.env.POSTGRESPASSWORD,
          database: process.env.POSTGRESDB,
          ssl: process.env.POSTGRESSSL === 'false' ? false : true,
          max: +(process.env.PG_POOL_MAX ?? 10),
          idleTimeoutMillis: +(process.env.PG_POOL_IDLE_TIMEOUT_MS ?? 30_000),
        }),
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
