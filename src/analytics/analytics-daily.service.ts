import { Inject, Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';
import { DELETED_EMAIL } from '../jobs/event-handlers/user-delete-event.handler';
import { ANALYTICS_CONFIG, AnalyticsConfig } from './analytics.config';
import { AnalyticsRunner, DAILY_LOCK_KEY } from './analytics-runner';
import {
  AnalyticsEvent,
  MixpanelPublisher,
} from './mixpanel-publisher.service';
import { mixpanelDate, num, personBlocks } from './analytics-blocks';

const PAGE = 2000;

export interface DailyOptions {
  /** History import: every lapse since launch, not only the last week's. */
  backfill?: boolean;
  /** Refresh home cities even when it is not Monday. */
  homeCities?: boolean;
}

/**
 * KPI tracking, once a day at 04:00 Sofia time: at-risk and churn events, lifecycle status on
 * profiles, the daily snapshot, home cities (Mondays), and deleting the Mixpanel profiles of
 * deleted accounts.
 */
@Injectable()
export class AnalyticsDailyService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(ANALYTICS_CONFIG) private readonly config: AnalyticsConfig,
    private readonly publisher: MixpanelPublisher,
    private readonly runner: AnalyticsRunner,
  ) {}

  @Cron('0 4 * * *', { name: 'analytics-daily', timeZone: 'Europe/Sofia' })
  async scheduledRun(): Promise<void> {
    if (!this.config.enabled) return;
    await this.runner.run(
      'Analytics daily',
      DAILY_LOCK_KEY,
      this.config.dailyHeartbeatUrl,
      () => this.daily(),
    );
  }

  async daily(options: DailyOptions = {}): Promise<string> {
    const isMonday =
      new Intl.DateTimeFormat('en-GB', {
        weekday: 'long',
        timeZone: 'Europe/Sofia',
      }).format(new Date()) === 'Monday';
    const result = {
      lapses: await this.sendAll(() =>
        this.lapseEvents(options.backfill ?? false),
      ),
      hostChurns: await this.sendAll(() =>
        this.hostChurnEvents(options.backfill ?? false),
      ),
      lifecycleProfiles: await this.updateLifecycleProfiles(),
      snapshots: await this.publisher.publishOnce(await this.snapshotEvents()),
      homeCities:
        isMonday || options.homeCities ? await this.updateHomeCities() : 0,
      deletedProfiles: await this.deleteProfilesOfDeletedAccounts(),
    };
    return JSON.stringify(result);
  }

  private async sendAll(nextPage: () => Promise<AnalyticsEvent[]>) {
    let sent = 0;
    for (;;) {
      const events = await nextPage();
      if (events.length === 0) break;
      const accepted = await this.publisher.publishOnce(events);
      sent += accepted;
      if (accepted === 0 || events.length < PAGE) break;
    }
    return sent;
  }

  /**
   * User At Risk 61 days and User Churned 90 days after a real event with no real event since,
   * dated on the mark. A mark is sent 3 days after it, so a late-confirmed event can still cancel
   * the lapse. The daily run looks back 10 days to cover missed runs; the import looks back to launch.
   */
  private async lapseEvents(backfill: boolean): Promise<AnalyticsEvent[]> {
    const { rows } = await this.pool.query(
      `WITH history AS (
           SELECT a.user_id, a.event_start, a.rule_version,
                  lead(a.event_start) OVER w AS next_start,
                  count(*) OVER w AS lifetime,
                  bool_or(a.role = 'host') OVER w AS ever_hosted
           FROM analytics_attendance a
           JOIN user_info u ON u.id = a.user_id AND NOT coalesce(u.is_deleted, false)
           WINDOW w AS (PARTITION BY a.user_id ORDER BY a.event_start, a.post_id)),
       marks AS (
           SELECT h.*, m.days, m.name, m.prefix,
                  h.event_start + make_interval(days => m.days) AS marked_at,
                  m.prefix || ':v' || h.rule_version || ':' || h.user_id || ':'
                      || to_char(h.event_start AT TIME ZONE 'Europe/Sofia', 'YYYY-MM-DD') AS insert_key
           FROM history h
           CROSS JOIN (VALUES (61, 'User At Risk', 'atrisk'), (90, 'User Churned', 'churn')) m(days, name, prefix)
           WHERE (h.next_start IS NULL OR h.next_start > h.event_start + make_interval(days => m.days))
             AND h.event_start + make_interval(days => m.days) <= now() - interval '3 days'
             AND ($1 OR h.event_start + make_interval(days => m.days) > now() - interval '10 days'))
       SELECT * FROM marks
       WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = marks.insert_key)
       ORDER BY marked_at, user_id
       LIMIT ${PAGE}`,
      [backfill],
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    return rows.map((r) => ({
      key: r.insert_key,
      name: r.name,
      distinctId: r.user_id,
      time: r.marked_at,
      properties: {
        ...people.get(r.user_id),
        ruleVersion: r.rule_version,
        lastRealEventAt: mixpanelDate(r.event_start),
        lifetimeRealEvents: num(r.lifetime),
        everHosted: r.ever_hosted,
      },
    }));
  }

  /** Host Churned: 90 days after a hosted real event with no hosted real event since. */
  private async hostChurnEvents(backfill: boolean): Promise<AnalyticsEvent[]> {
    const { rows } = await this.pool.query(
      `WITH hosted AS (
           SELECT a.user_id, a.event_start, a.rule_version,
                  lead(a.event_start) OVER w AS next_start,
                  count(*) OVER w AS lifetime_hosted
           FROM analytics_attendance a
           JOIN user_info u ON u.id = a.user_id AND NOT coalesce(u.is_deleted, false)
           WHERE a.role = 'host'
           WINDOW w AS (PARTITION BY a.user_id ORDER BY a.event_start, a.post_id)),
       marks AS (
           SELECT h.*, h.event_start + interval '90 days' AS marked_at,
                  'hostchurn:v' || h.rule_version || ':' || h.user_id || ':'
                      || to_char(h.event_start AT TIME ZONE 'Europe/Sofia', 'YYYY-MM-DD') AS insert_key
           FROM hosted h
           WHERE (h.next_start IS NULL OR h.next_start > h.event_start + interval '90 days')
             AND h.event_start + interval '90 days' <= now() - interval '3 days'
             AND ($1 OR h.event_start + interval '90 days' > now() - interval '10 days'))
       SELECT * FROM marks
       WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = marks.insert_key)
       ORDER BY marked_at, user_id
       LIMIT ${PAGE}`,
      [backfill],
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    return rows.map((r) => ({
      key: r.insert_key,
      name: 'Host Churned',
      distinctId: r.user_id,
      time: r.marked_at,
      properties: {
        ...people.get(r.user_id),
        ruleVersion: r.rule_version,
        lastHostedRealEventAt: mixpanelDate(r.event_start),
        lifetimeHostedRealEvents: num(r.lifetime_hosted),
      },
    }));
  }

  /**
   * lifecycleStatus on every profile whose status changed. The key names the status and the last real
   * event it is based on, so each change is set once.
   */
  private async updateLifecycleProfiles(): Promise<number> {
    let updated = 0;
    for (;;) {
      const { rows } = await this.pool.query(
        `WITH last AS (
             SELECT u.id, max(a.event_start) AS last_start
             FROM user_info u
             LEFT JOIN analytics_attendance a ON a.user_id = u.id
             WHERE NOT coalesce(u.is_deleted, false)
             GROUP BY u.id),
         status AS (
             SELECT id, CASE WHEN last_start IS NULL THEN 'new'
                             WHEN last_start >= now() - interval '60 days' THEN 'active'
                             WHEN last_start >= now() - interval '90 days' THEN 'at_risk'
                             ELSE 'churned' END AS status,
                    last_start
             FROM last),
         keyed AS (
             SELECT id, status, 'lifecycle:' || id || ':' || status || ':'
                        || coalesce(to_char(last_start AT TIME ZONE 'Europe/Sofia', 'YYYY-MM-DD'), 'never') AS insert_key
             FROM status)
         SELECT * FROM keyed
         WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = keyed.insert_key)
         LIMIT ${PAGE}`,
      );
      if (rows.length === 0) break;
      await this.publisher.updateProfiles(
        rows.map((r) => ({
          distinctId: r.id,
          set: { lifecycleStatus: r.status },
        })),
      );
      await this.publisher.recordSent(
        rows.map((r) => ({
          key: r.insert_key,
          name: 'profile:lifecycleStatus',
        })),
      );
      updated += rows.length;
      if (rows.length < PAGE) break;
    }
    return updated;
  }

  /**
   * Daily Snapshot for the day that just ended, dated 12:00 Sofia time that day: one row for
   * everything and one per city. People are counted by home city, clubs and paying members by the
   * club's city.
   */
  private async snapshotEvents(): Promise<AnalyticsEvent[]> {
    const {
      rows: [day],
    } = await this.pool.query(
      `SELECT d::text AS date, (d + time '12:00') AT TIME ZONE 'Europe/Sofia' AS at
       FROM (SELECT (now() AT TIME ZONE 'Europe/Sofia')::date - 1 AS d) x`,
    );
    const { rows } = await this.pool.query(
      `WITH people AS (
           SELECT rc.city, rc.country, max(a.event_start) AS last_start
           FROM user_info u
           LEFT JOIN LATERAL resolve_city(u.latitude, u.longitude) rc ON true
           LEFT JOIN analytics_attendance a ON a.user_id = u.id
           WHERE NOT coalesce(u.is_deleted, false)
           GROUP BY u.id, rc.city, rc.country),
       clubs AS (
           SELECT c.id, rc.city, rc.country
           FROM club c
           LEFT JOIN LATERAL resolve_city(c.latitude, c.longitude) rc ON true),
       paying AS (
           SELECT cl.city, cl.country
           FROM club_member_subscription s
           JOIN club_tier t ON t.id = s.club_tier_id
           JOIN clubs cl ON cl.id = t.club_id
           WHERE s.status = 'ACTIVE' AND t.monthly_price > 0),
       metrics AS (
           SELECT city, country, 0 AS clubs, 0 AS paying,
                  (last_start >= now() - interval '60 days')::int AS active,
                  (last_start < now() - interval '60 days' AND last_start >= now() - interval '90 days')::int AS at_risk,
                  (last_start < now() - interval '90 days')::int AS churned
           FROM people
           UNION ALL SELECT city, country, 1, 0, 0, 0, 0 FROM clubs
           UNION ALL SELECT city, country, 0, 1, 0, 0, 0 FROM paying)
       SELECT grouping(city, country) = 3 AS all_scope, city, country,
              sum(clubs) AS total_clubs, sum(paying) AS active_paying_members,
              coalesce(sum(active), 0) AS active_users, coalesce(sum(at_risk), 0) AS at_risk_users,
              coalesce(sum(churned), 0) AS churned_users
       FROM metrics
       GROUP BY GROUPING SETS ((), (city, country))
       HAVING grouping(city, country) = 3 OR city IS NOT NULL`,
    );
    return rows.map((r) => {
      const scope = r.all_scope ? 'all' : 'city';
      return {
        key: r.all_scope
          ? `snap:${day.date}:all`
          : `snap:${day.date}:city:${r.country}:${r.city}`,
        name: 'Daily Snapshot',
        distinctId: 'system',
        time: day.at,
        properties: {
          scope,
          city: r.all_scope ? undefined : r.city,
          country: r.all_scope ? undefined : r.country,
          totalClubs: num(r.total_clubs),
          activePayingMembers: num(r.active_paying_members),
          activeUsers: num(r.active_users),
          atRiskUsers: num(r.at_risk_users),
          churnedUsers: num(r.churned_users),
        },
      };
    });
  }

  /** homeCity and homeCountry from each profile's location, set when they changed. */
  private async updateHomeCities(): Promise<number> {
    let updated = 0;
    for (;;) {
      const { rows } = await this.pool.query(
        `WITH homes AS (
             SELECT u.id, rc.city, rc.country,
                    'homecity:' || u.id || ':' || rc.country || ':' || rc.city AS insert_key
             FROM user_info u
             CROSS JOIN LATERAL resolve_city(u.latitude, u.longitude) rc
             WHERE NOT coalesce(u.is_deleted, false))
         SELECT * FROM homes
         WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = homes.insert_key)
         LIMIT ${PAGE}`,
      );
      if (rows.length === 0) break;
      await this.publisher.updateProfiles(
        rows.map((r) => ({
          distinctId: r.id,
          set: { homeCity: r.city, homeCountry: r.country },
        })),
      );
      await this.publisher.recordSent(
        rows.map((r) => ({ key: r.insert_key, name: 'profile:homeCity' })),
      );
      updated += rows.length;
      if (rows.length < PAGE) break;
    }
    return updated;
  }

  /**
   * Deletes the Mixpanel profile of every account whose clean-up has run (see
   * UserDeleteEventHandler). Their past events stay.
   */
  private async deleteProfilesOfDeletedAccounts(): Promise<number> {
    let deleted = 0;
    for (;;) {
      const { rows } = await this.pool.query(
        `SELECT u.id FROM user_info u
         WHERE u.is_deleted AND u.email = $1
           AND NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = 'profiledelete:' || u.id)
         LIMIT ${PAGE}`,
        [DELETED_EMAIL],
      );
      if (rows.length === 0) break;
      await this.publisher.deleteProfiles(rows.map((r) => r.id));
      await this.publisher.recordSent(
        rows.map((r) => ({
          key: `profiledelete:${r.id}`,
          name: 'profile:delete',
        })),
      );
      deleted += rows.length;
      if (rows.length < PAGE) break;
    }
    return deleted;
  }
}
