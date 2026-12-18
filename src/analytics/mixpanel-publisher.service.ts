import { Inject, Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { createHash } from 'crypto';
import { Pool } from 'pg';
import { firstValueFrom } from 'rxjs';
import { PG_POOL } from '../database/database.module';
import { ANALYTICS_CONFIG, AnalyticsConfig } from './analytics.config';

/** One Mixpanel event, keyed so that sending it again can never count twice. */
export interface AnalyticsEvent {
  /** Readable and deterministic, e.g. att:v1:{postId}:{userId}. Its MD5 is the $insert_id. */
  key: string;
  name: string;
  distinctId: string;
  time: Date;
  /** Undefined values are left out. */
  properties: Record<string, unknown>;
}

export interface ProfileUpdate {
  distinctId: string;
  set?: Record<string, unknown>;
  setOnce?: Record<string, unknown>;
}

/** Most events /import accepts in one request. */
const IMPORT_BATCH = 2000;
/** Mixpanel's suggested batch for profile updates (the limit is 2000). */
const PROFILE_BATCH = 200;

/**
 * The only path to Mixpanel for KPI tracking. Events go to /import, which accepts any timestamp
 * (the normal /track drops events older than 5 days), each with an explicit time and a
 * deterministic $insert_id. A key is recorded in analytics_sent only once Mixpanel has accepted the
 * event, so a retry after a failure sends exactly what is missing.
 */
@Injectable()
export class MixpanelPublisher {
  private readonly logger = new Logger(MixpanelPublisher.name, {
    timestamp: true,
  });

  constructor(
    private readonly http: HttpService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(ANALYTICS_CONFIG) private readonly config: AnalyticsConfig,
  ) {}

  /** 32 hex characters, within Mixpanel's 36-character limit for $insert_id. */
  static insertId(key: string): string {
    return createHash('md5').update(key).digest('hex');
  }

  /**
   * Sends the events and records each one Mixpanel accepted. Events it rejects as invalid are
   * logged and left unrecorded, so they are tried again on the next run. Network errors, rate
   * limits and server errors throw: the run fails and the next one retries.
   *
   * @return how many events were accepted
   */
  async publishOnce(events: AnalyticsEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    this.assertWritable(true);
    let accepted = 0;
    for (let i = 0; i < events.length; i += IMPORT_BATCH) {
      const batch = events.slice(i, i + IMPORT_BATCH);
      const body = batch.map((e) => ({
        event: e.name,
        properties: {
          ...withoutUndefined(e.properties),
          time: e.time.getTime(),
          distinct_id: e.distinctId,
          $insert_id: MixpanelPublisher.insertId(e.key),
        },
      }));
      const response = await firstValueFrom(
        this.http.post(`${this.config.apiHost}/import`, body, {
          params: { strict: 1, project_id: this.config.projectId },
          auth: {
            username: this.config.serviceAccountUsername,
            password: this.config.serviceAccountSecret,
          },
          headers: { 'Content-Type': 'application/json' },
          // 400 is a partial success: the valid events were imported, the rest are listed.
          validateStatus: (status) => status === 200 || status === 400,
        }),
      );
      let failed = new Set<string>();
      if (response.status === 400) {
        const records: { insert_id: string; field: string; message: string }[] =
          response.data?.failed_records ?? [];
        failed = new Set(records.map((r) => r.insert_id));
        this.logger.error(
          `Mixpanel rejected ${records.length} of ${batch.length} events: ` +
            JSON.stringify(records.slice(0, 5)),
        );
        if (failed.size === 0) {
          throw new Error(
            `Mixpanel import returned 400 without failed records: ${JSON.stringify(response.data)}`,
          );
        }
      }
      const ok = batch.filter(
        (e) => !failed.has(MixpanelPublisher.insertId(e.key)),
      );
      await this.recordSent(ok.map((e) => ({ key: e.key, name: e.name })));
      accepted += ok.length;
    }
    return accepted;
  }

  /** Sets profile properties. Throws when Mixpanel does not confirm the update. */
  async updateProfiles(updates: ProfileUpdate[]): Promise<void> {
    const operations = updates.flatMap((u) =>
      [
        ...(u.set ? [{ $set: withoutUndefined(u.set) }] : []),
        ...(u.setOnce ? [{ $set_once: withoutUndefined(u.setOnce) }] : []),
      ].map((op) => ({
        $token: this.config.projectToken,
        $distinct_id: u.distinctId,
        $ip: '0',
        ...op,
      })),
    );
    await this.engage(operations);
  }

  /** Deletes profiles and everything on them. Their past events stay. */
  async deleteProfiles(distinctIds: string[]): Promise<void> {
    await this.engage(
      distinctIds.map((id) => ({
        $token: this.config.projectToken,
        $distinct_id: id,
        $delete: 'true',
        $ignore_alias: true,
      })),
    );
  }

  /** Records keys of work done outside /import (profile updates), so it is not repeated. */
  async recordSent(entries: { key: string; name: string }[]): Promise<void> {
    if (entries.length === 0) return;
    await this.pool.query(
      `INSERT INTO analytics_sent (insert_key, event_name)
       SELECT * FROM unnest($1::varchar[], $2::varchar[])
       ON CONFLICT (insert_key) DO NOTHING`,
      [entries.map((e) => e.key), entries.map((e) => e.name)],
    );
  }

  private async engage(operations: object[]): Promise<void> {
    if (operations.length === 0) return;
    this.assertWritable(false);
    for (let i = 0; i < operations.length; i += PROFILE_BATCH) {
      const response = await firstValueFrom(
        this.http.post(
          `${this.config.apiHost}/engage`,
          operations.slice(i, i + PROFILE_BATCH),
          {
            params: { verbose: 1 },
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );
      // /engage answers 200 even when the update was rejected; the body says whether it worked.
      if (response.data?.status !== 1) {
        throw new Error(
          `Mixpanel rejected a profile update: ${JSON.stringify(response.data)}`,
        );
      }
    }
  }

  /** Outside PROD, writing to the production project is refused, as SesService refuses to send. */
  private assertWritable(needsServiceAccount: boolean): void {
    const c = this.config;
    if (!c.projectId || !c.projectToken) {
      throw new Error(
        'Mixpanel analytics project is not configured (MIXPANEL_ANALYTICS_PROJECT_ID, _TOKEN)',
      );
    }
    if (
      needsServiceAccount &&
      (!c.serviceAccountUsername || !c.serviceAccountSecret)
    ) {
      throw new Error(
        'Mixpanel service account is not configured (MIXPANEL_SERVICE_ACCOUNT_USERNAME, _SECRET)',
      );
    }
    if (!c.isProduction && c.projectId === c.productionProjectId) {
      throw new Error(
        `Refusing to write to the production Mixpanel project ${c.projectId} outside PROD; use a test project`,
      );
    }
  }
}

function withoutUndefined(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(([, v]) => v !== undefined),
  );
}
