import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';

/** Advisory lock keys, one per job, so two instances never run the same job at once. */
export const SYNC_LOCK_KEY = 731_001;
export const DAILY_LOCK_KEY = 731_002;

/**
 * Runs one analytics job: holds its Postgres advisory lock for the whole run, and catches every
 * error (an unhandled rejection would restart the service). A failed run is logged as an error; the
 * next run retries what it missed.
 */
@Injectable()
export class AnalyticsRunner {
  private readonly logger = new Logger('Analytics', { timestamp: true });

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** @return false when another run holds the lock or the job failed */
  async run(
    name: string,
    lockKey: number,
    job: () => Promise<string>,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    let locked = false;
    try {
      const { rows } = await client.query(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [lockKey],
      );
      locked = rows[0].locked;
      if (!locked) {
        this.logger.warn(`${name}: skipped, the previous run is still going`);
        return false;
      }
      const started = Date.now();
      const summary = await job();
      this.logger.log(
        `${name} done in ${Math.round((Date.now() - started) / 1000)}s: ${summary}`,
      );
      return true;
    } catch (err) {
      this.logger.error(`${name} failed: ${err?.message}`, err?.stack);
      return false;
    } finally {
      if (locked) {
        await client
          .query('SELECT pg_advisory_unlock($1)', [lockKey])
          .catch(() => undefined);
      }
      client.release();
    }
  }
}
