import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';
import { ANALYTICS_CONFIG, AnalyticsConfig } from './analytics.config';
import { AnalyticsRunner, SYNC_LOCK_KEY } from './analytics-runner';
import {
  AnalyticsEvent,
  MixpanelPublisher,
  ProfileUpdate,
} from './mixpanel-publisher.service';
import {
  daysBetween,
  eventBlocks,
  mixpanelDate,
  num,
  personBlocks,
} from './analytics-blocks';

/** Rows sent per query; the queries repeat until nothing is left. */
const PAGE = 2000;

export interface SyncOptions {
  /** History import: judge every ended event, not only those inside the proof window. */
  backfill?: boolean;
}

/**
 * KPI tracking, every 15 minutes. Moves each ended event through four steps (ended, real, attended,
 * summary) with the database functions from the API's changelog, then sends everything not sent
 * yet: the four event steps, payments, refunds and club subscription cancellations.
 *
 * Every event is keyed (see MixpanelPublisher), so a second run, or a run after downtime, sends
 * nothing twice and catches up on what was missed.
 */
@Injectable()
export class AnalyticsSyncService {
  private readonly logger = new Logger(AnalyticsSyncService.name, {
    timestamp: true,
  });

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(ANALYTICS_CONFIG) private readonly config: AnalyticsConfig,
    private readonly publisher: MixpanelPublisher,
    private readonly runner: AnalyticsRunner,
  ) {}

  @Cron('*/15 * * * *', { name: 'analytics-sync', timeZone: 'Europe/Sofia' })
  async scheduledRun(): Promise<void> {
    if (!this.config.enabled) return;
    await this.runner.run(
      'Analytics sync',
      SYNC_LOCK_KEY,
      this.config.syncHeartbeatUrl,
      () => this.sync(),
    );
  }

  /** One full pass. The history import calls it with backfill. */
  async sync(options: SyncOptions = {}): Promise<string> {
    const judged = await this.judge(options);
    const sent = {
      ended: await this.sendAll(() => this.endedEvents()),
      real: await this.sendAll(() => this.realEvents()),
      attended: await this.sendAll(() => this.attendedEvents()),
      summary: await this.sendAll(() => this.summaryEvents()),
      payments: await this.sendAll(() => this.paymentEvents()),
      refunds: await this.sendAll(() => this.refundEvents()),
      cancellations: await this.sendAll(() => this.cancellationEvents()),
    };
    return `judged ${JSON.stringify(judged)}, sent ${JSON.stringify(sent)}`;
  }

  // ---------------------------------------------------------------------------
  // Judging: the rules are database functions, so this only picks which events to judge.
  // ---------------------------------------------------------------------------

  private async judge({ backfill = false }: SyncOptions) {
    const c = this.config;
    const count = async (sql: string, params: unknown[] = []) => {
      const { rows } = await this.pool.query(
        `SELECT count(*) FILTER (WHERE r) AS n FROM (${sql}) x(r)`,
        params,
      );
      return Number(rows[0].n);
    };
    // 1. Ended: snapshot every ended post not seen yet.
    const ended = await count(
      `SELECT analytics_record_event(p.id) FROM post p
       WHERE p.status = 'HAS_ENDED' AND NOT EXISTS (SELECT 1 FROM analytics_event e WHERE e.post_id = p.id)`,
    );
    // 2. Real: proof counts only inside the proof window (all of history for the import).
    const real = await count(
      `SELECT analytics_confirm_real(post_id) FROM analytics_event
       WHERE real_confirmed_at IS NULL AND deleted_at IS NULL
         AND ($1 OR ended_at > now() - make_interval(days => $2))`,
      [backfill, c.proofWindowDays],
    );
    // 3. Attended: once the wait for likes and no-show marks has passed, until the window closes.
    const { rows: attendedRows } = await this.pool.query(
      `SELECT coalesce(sum(analytics_record_attendances(post_id)), 0) AS n FROM analytics_event
       WHERE real_confirmed_at IS NOT NULL AND deleted_at IS NULL
         AND ended_at <= now() - make_interval(hours => $1)
         AND ($2 OR ended_at > now() - make_interval(days => $3))`,
      [c.attendWaitHours, backfill, c.proofWindowDays],
    );
    // 4. Summary: counted once, after its wait. The import keeps the wait too, so a recent
    // event is not summarized before its likes and no-show marks are in.
    const summarized = await count(
      `SELECT analytics_summarize_event(post_id) FROM analytics_event
       WHERE summarized_at IS NULL AND deleted_at IS NULL
         AND ended_at <= now() - make_interval(hours => $1)`,
      [c.summaryWaitHours],
    );
    return { ended, real, attendances: Number(attendedRows[0].n), summarized };
  }

  // ---------------------------------------------------------------------------
  // Sending: each query returns up to a page of events with no key in analytics_sent yet.
  // ---------------------------------------------------------------------------

  private async sendAll(
    nextPage: () => Promise<{
      events: AnalyticsEvent[];
      after?: () => Promise<void>;
    }>,
  ) {
    let sent = 0;
    for (;;) {
      const { events, after } = await nextPage();
      if (events.length === 0) break;
      const accepted = await this.publisher.publishOnce(events);
      sent += accepted;
      if (after) await after();
      // Stop when nothing went through (every event invalid), or this was the last page.
      if (accepted === 0 || events.length < PAGE) break;
    }
    return sent;
  }

  private async endedEvents() {
    const { rows } = await this.pool.query(
      `SELECT e.post_id, e.event_start,
              CASE WHEN EXISTS (SELECT 1 FROM post p WHERE p.id = e.post_id)
                   THEN (SELECT count(*) FROM post_participant pp WHERE pp.post_id = e.post_id AND pp.type <> 0)
                   ELSE e.guests_joined END AS guests_joined
       FROM analytics_event e
       WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = 'ended:' || e.post_id)
       ORDER BY e.event_start, e.post_id
       LIMIT ${PAGE}`,
    );
    const blocks = await eventBlocks(
      this.pool,
      rows.map((r) => r.post_id),
    );
    const missing = rows.filter((r) => !blocks.has(r.post_id));
    if (missing.length) {
      this.logger.error(
        `No event block for posts ${missing.map((r) => r.post_id).join(', ')}; not sent`,
      );
    }
    return {
      events: rows
        .filter((r) => blocks.has(r.post_id))
        .map((r) => {
          const block = blocks.get(r.post_id);
          return {
            key: `ended:${r.post_id}`,
            name: 'Event Ended',
            distinctId: block.hostId,
            time: r.event_start,
            properties: { ...block, guestsJoined: num(r.guests_joined) },
          };
        }),
    };
  }

  private async realEvents() {
    const { rows } = await this.pool.query(
      `WITH hosted AS (
           SELECT e.post_id,
                  row_number() OVER w AS hosted_number,
                  lag(e.event_start) OVER w AS prev_start,
                  first_value(e.event_start) OVER w AS first_start
           FROM analytics_event e
           WHERE e.real_confirmed_at IS NOT NULL
           WINDOW w AS (PARTITION BY e.host_id ORDER BY e.event_start, e.post_id))
       SELECT e.post_id, e.host_id, e.event_start, e.ended_at, e.real_confirmed_at, e.confirmed_by,
              e.rule_version, e.finalized_on_delete, h.hosted_number, h.prev_start,
              EXISTS (SELECT 1 FROM analytics_attendance a
                      WHERE a.user_id = e.host_id AND a.role = 'guest' AND a.event_start < h.first_start)
                  AS host_attended_before
       FROM analytics_event e
       JOIN hosted h ON h.post_id = e.post_id
       WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s
                         WHERE s.insert_key = 'real:v' || e.rule_version || ':' || e.post_id)
       ORDER BY e.event_start, e.post_id
       LIMIT ${PAGE}`,
    );
    const blocks = await eventBlocks(
      this.pool,
      rows.map((r) => r.post_id),
    );
    const windowMs = (this.config.proofWindowDays + 1) * 86_400_000;
    return {
      events: rows.map((r) => {
        const confirmMs = r.real_confirmed_at.getTime() - r.ended_at.getTime();
        return {
          key: `real:v${r.rule_version}:${r.post_id}`,
          name: 'Real Event',
          distinctId: r.host_id,
          // 5 seconds after the start: funnels treat steps within 2 seconds as interchangeable, and the
          // event's own Event Ended must not count as the host's next event.
          time: new Date(r.event_start.getTime() + 5_000),
          properties: {
            ...blocks.get(r.post_id),
            ruleVersion: r.rule_version,
            confirmedBy: r.confirmed_by,
            // Confirmed by the history import long after the window: the time is meaningless.
            hoursToConfirm:
              confirmMs <= windowMs
                ? Math.round((confirmMs / 3_600_000) * 10) / 10
                : undefined,
            finalizedOnDelete: r.finalized_on_delete,
            hostedRealEventNumber: num(r.hosted_number),
            isFirstHostedRealEvent: num(r.hosted_number) === 1,
            hostAttendedBefore: r.host_attended_before,
            daysSincePrevHostedRealEvent: r.prev_start
              ? daysBetween(r.prev_start, r.event_start)
              : undefined,
          },
        };
      }),
    };
  }

  private async attendedEvents() {
    const { rows } = await this.pool.query(
      `WITH history AS (
           SELECT a.post_id, a.user_id,
                  row_number() OVER w AS real_event_number,
                  lag(a.event_start) OVER w AS prev_start
           FROM analytics_attendance a
           WINDOW w AS (PARTITION BY a.user_id ORDER BY a.event_start, a.post_id))
       SELECT a.post_id, a.user_id, a.role, a.attended_via, a.event_start, a.rule_version,
              h.real_event_number, h.prev_start,
              EXISTS (SELECT 1 FROM analytics_event e JOIN club_member cm ON cm.club_id = e.club_id
                      WHERE e.post_id = a.post_id AND cm.user_id = a.user_id) AS is_club_member,
              coalesce((SELECT analytics_to_eur(sc.amount / 100.0, sc.currency) FROM stripe_charge sc
                        WHERE sc.post_id = a.post_id AND sc.user_id = a.user_id
                          AND sc.type_of_charge = 'regular' AND sc.paid_at IS NOT NULL
                        ORDER BY sc.paid_at DESC LIMIT 1), 0) AS ticket_price
       FROM analytics_attendance a
       JOIN history h ON h.post_id = a.post_id AND h.user_id = a.user_id
       JOIN user_info u ON u.id = a.user_id AND NOT coalesce(u.is_deleted, false)
       WHERE NOT EXISTS (SELECT 1 FROM analytics_sent s
                         WHERE s.insert_key = 'att:v' || a.rule_version || ':' || a.post_id || ':' || a.user_id)
       ORDER BY a.event_start, a.post_id, a.user_id
       LIMIT ${PAGE}`,
    );
    const blocks = await eventBlocks(
      this.pool,
      rows.map((r) => r.post_id),
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    const events = rows
      .filter((r) => people.has(r.user_id))
      .map((r) => {
        const daysSincePrev = r.prev_start
          ? daysBetween(r.prev_start, r.event_start)
          : undefined;
        return {
          key: `att:v${r.rule_version}:${r.post_id}:${r.user_id}`,
          name: 'Real Event Attended',
          distinctId: r.user_id,
          time: r.event_start,
          properties: {
            ...blocks.get(r.post_id),
            ...people.get(r.user_id),
            ruleVersion: r.rule_version,
            role: r.role,
            attendedVia: r.attended_via,
            ticketPrice: num(r.ticket_price),
            isClubMember: r.is_club_member,
            realEventNumber: num(r.real_event_number),
            isFirstRealEvent: num(r.real_event_number) === 1,
            daysSincePrevRealEvent: daysSincePrev,
            isReturning: daysSincePrev !== undefined && daysSincePrev <= 60,
          },
        };
      });
    // Their profiles follow the attendances, best effort: the daily job corrects the status.
    const after = async () => {
      try {
        await this.publisher.updateProfiles(
          await this.attendanceProfiles(events.map((e) => e.distinctId)),
        );
      } catch (err) {
        this.logger.error(
          `Could not update profiles after attendances: ${err?.message}`,
        );
      }
    };
    return { events, after };
  }

  private async attendanceProfiles(
    userIds: string[],
  ): Promise<ProfileUpdate[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.pool.query(
      `SELECT a.user_id,
              min(a.event_start) AS first_start,
              max(a.event_start) AS last_start,
              count(*) AS lifetime,
              max(a.event_start) FILTER (WHERE a.role = 'host') AS last_hosted,
              count(*) FILTER (WHERE a.role = 'host') AS lifetime_hosted,
              rc.city, rc.country
       FROM analytics_attendance a
       JOIN user_info u ON u.id = a.user_id
       LEFT JOIN LATERAL resolve_city(u.latitude, u.longitude) rc ON true
       WHERE a.user_id = ANY($1::varchar[])
       GROUP BY a.user_id, rc.city, rc.country`,
      [[...new Set(userIds)]],
    );
    return rows.map((r) => ({
      distinctId: r.user_id,
      set: {
        lastRealEventAt: mixpanelDate(r.last_start),
        lifetimeRealEvents: num(r.lifetime),
        lastHostedRealEventAt: mixpanelDate(r.last_hosted),
        lifetimeHostedRealEvents: num(r.lifetime_hosted) || undefined,
        lifecycleStatus: lifecycleStatus(r.last_start),
        homeCity: r.city ?? undefined,
        homeCountry: r.country ?? undefined,
      },
      setOnce: { firstRealEventAt: mixpanelDate(r.first_start) },
    }));
  }

  private async summaryEvents() {
    const { rows } = await this.pool.query(
      `SELECT e.*
       FROM analytics_event e
       WHERE e.summarized_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM analytics_sent s
                         WHERE s.insert_key = 'summary:v' || e.rule_version || ':' || e.post_id)
       ORDER BY e.event_start, e.post_id
       LIMIT ${PAGE}`,
    );
    const blocks = await eventBlocks(
      this.pool,
      rows.map((r) => r.post_id),
    );
    return {
      events: rows.map((r) => ({
        key: `summary:v${r.rule_version}:${r.post_id}`,
        name: 'Event Summary',
        distinctId: r.host_id,
        time: r.event_start,
        properties: {
          ...blocks.get(r.post_id),
          ruleVersion: r.rule_version,
          isReal: r.summary_is_real,
          finalizedOnDelete: r.finalized_on_delete,
          peopleCount: num(r.people_count),
          guestsJoined: num(r.guests_joined),
          guestsArrived: num(r.guests_arrived),
          guestsNoShow: num(r.guests_no_show),
          guestsEligibleToRate: num(r.guests_eligible_to_rate),
          guestsRated: num(r.guests_rated),
          guestsAttended: num(r.guests_attended),
          avgRating: num(r.avg_rating),
          ticketsSoldNet: num(r.tickets_sold_net),
        },
      })),
    };
  }

  private async paymentEvents() {
    const { rows } = await this.pool.query(
      `SELECT sc.id, sc.user_id, sc.post_id, sc.club_id, sc.tier_id, sc.type_of_charge, sc.paid_at,
              analytics_to_eur(sc.amount / 100.0, sc.currency) AS amount_eur,
              analytics_to_eur(coalesce(sc.application_fee, 0) / 100.0, sc.currency) AS fee_eur,
              NOT EXISTS (SELECT 1 FROM stripe_charge o
                          WHERE o.user_id = sc.user_id AND o.paid_at < sc.paid_at
                            AND o.type_of_charge IN ('regular', 'club_subscription')) AS is_first_payment,
              t.name AS tier_name
       FROM stripe_charge sc
       JOIN user_info u ON u.id = sc.user_id AND NOT coalesce(u.is_deleted, false)
       LEFT JOIN club_tier t ON t.id = sc.tier_id
       WHERE sc.paid_at IS NOT NULL AND sc.amount IS NOT NULL
         AND sc.type_of_charge IN ('regular', 'club_subscription')
         AND NOT EXISTS (SELECT 1 FROM analytics_sent s WHERE s.insert_key = 'pay:' || sc.id)
       ORDER BY sc.paid_at, sc.id
       LIMIT ${PAGE}`,
    );
    const tickets = rows.filter((r) => r.type_of_charge === 'regular');
    const blocks = await eventBlocks(
      this.pool,
      tickets.map((r) => r.post_id),
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    return {
      events: rows.map((r) => {
        const isTicket = r.type_of_charge === 'regular';
        return {
          key: `pay:${r.id}`,
          name: 'Payment Succeeded',
          distinctId: r.user_id,
          time: r.paid_at,
          properties: {
            ...(isTicket
              ? (blocks.get(r.post_id) ?? { postId: r.post_id })
              : {}),
            ...people.get(r.user_id),
            paymentType: isTicket ? 'ticket' : 'club_subscription',
            amountEur: num(r.amount_eur),
            togedaFeeEur: num(r.fee_eur),
            isFirstPayment: r.is_first_payment,
            clubId: isTicket
              ? (blocks.get(r.post_id)?.clubId as string | undefined)
              : r.club_id,
            tierId: isTicket ? undefined : r.tier_id,
            tierName: isTicket ? undefined : (r.tier_name ?? undefined),
          },
        };
      }),
    };
  }

  /**
   * Ticket refunds. charge.refunded keeps running totals, so a second partial refund of the same
   * charge is a new event for the difference; the totals already sent are in the earlier keys.
   */
  private async refundEvents() {
    const { rows } = await this.pool.query(
      `SELECT sc.id, sc.user_id, sc.post_id, sc.refunded_at, sc.amount_refunded,
              coalesce(sc.application_fee_refunded, 0) AS fee_refunded,
              analytics_to_eur((sc.amount_refunded - coalesce(prev.amount, 0)) / 100.0, sc.currency) AS amount_eur,
              analytics_to_eur((coalesce(sc.application_fee_refunded, 0) - coalesce(prev.fee, 0)) / 100.0, sc.currency) AS fee_eur
       FROM stripe_charge sc
       JOIN user_info u ON u.id = sc.user_id AND NOT coalesce(u.is_deleted, false)
       LEFT JOIN LATERAL (
           SELECT max(split_part(s.insert_key, ':', 3)::bigint) AS amount,
                  max(split_part(s.insert_key, ':', 4)::bigint) AS fee
           FROM analytics_sent s
           WHERE starts_with(s.insert_key, 'refund:' || sc.id || ':')) prev ON true
       WHERE sc.type_of_charge = 'regular' AND sc.refunded_at IS NOT NULL AND coalesce(sc.amount_refunded, 0) > 0
         AND NOT EXISTS (SELECT 1 FROM analytics_sent s
                         WHERE s.insert_key = 'refund:' || sc.id || ':' || sc.amount_refunded || ':'
                                              || coalesce(sc.application_fee_refunded, 0))
       ORDER BY sc.refunded_at, sc.id
       LIMIT ${PAGE}`,
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    return {
      events: rows.map((r) => ({
        key: `refund:${r.id}:${r.amount_refunded}:${r.fee_refunded}`,
        name: 'Payment Refunded',
        distinctId: r.user_id,
        time: r.refunded_at,
        properties: {
          ...people.get(r.user_id),
          paymentType: 'ticket',
          amountEur: num(r.amount_eur),
          togedaFeeEur: num(r.fee_eur),
          postId: r.post_id,
        },
      })),
    };
  }

  /**
   * Paid club subscriptions set to end. The key carries the cancel time, so a subscription canceled
   * again after a revoked cancellation is a new event. One revoked before it was sent is skipped.
   */
  private async cancellationEvents() {
    const { rows } = await this.pool.query(
      `SELECT c.*, floor(extract(epoch FROM c.canceled_at))::bigint AS canceled_epoch,
              analytics_to_eur(c.monthly_price::numeric, c.currency) AS monthly_price_eur
       FROM club_subscription_cancellation c
       JOIN user_info u ON u.id = c.user_id AND NOT coalesce(u.is_deleted, false)
       WHERE c.revoked_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM analytics_sent s
                         WHERE s.insert_key = 'subcancel:' || c.stripe_subscription_id || ':'
                                              || floor(extract(epoch FROM c.canceled_at))::bigint)
       ORDER BY c.canceled_at, c.id
       LIMIT ${PAGE}`,
    );
    const people = await personBlocks(
      this.pool,
      rows.map((r) => r.user_id),
    );
    return {
      events: rows.map((r) => ({
        key: `subcancel:${r.stripe_subscription_id}:${r.canceled_epoch}`,
        name: 'Club Subscription Canceled',
        distinctId: r.user_id,
        time: r.canceled_at,
        properties: {
          ...people.get(r.user_id),
          cancelReason: r.reason,
          clubId: r.club_id,
          tierId: r.tier_id,
          tierName: r.tier_name ?? undefined,
          monthlyPriceEur: num(r.monthly_price_eur),
          daysSubscribed: r.subscribed_at
            ? daysBetween(r.subscribed_at, r.canceled_at)
            : undefined,
        },
      })),
    };
  }
}

/** new (never attended), active (last real event 60 days ago or less), at_risk (61 to 90), churned. */
export function lifecycleStatus(
  lastRealEvent: Date | null,
  now: Date = new Date(),
): string {
  if (!lastRealEvent) return 'new';
  const days = daysBetween(lastRealEvent, now);
  if (days <= 60) return 'active';
  if (days <= 90) return 'at_risk';
  return 'churned';
}
