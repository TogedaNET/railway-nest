import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { of } from 'rxjs';
import { UserDeleteEventHandler } from '../jobs/event-handlers';
import { AnalyticsConfig, readAnalyticsConfig } from './analytics.config';
import { AnalyticsDailyService } from './analytics-daily.service';
import { AnalyticsRunner } from './analytics-runner';
import { AnalyticsSyncService } from './analytics-sync.service';
import { MixpanelPublisher } from './mixpanel-publisher.service';

/**
 * Runs the analytics jobs against a real database with a fake Mixpanel. Needs an empty PostGIS
 * database with the API's Liquibase changelog applied; it truncates the tables it seeds.
 *
 *   ANALYTICS_IT_DATABASE_URL=postgres://postgres:pw@localhost:55444/togeda npx jest analytics.integration
 *
 * Skipped without the variable.
 */
const url = process.env.ANALYTICS_IT_DATABASE_URL;
const describeWithDb = url ? describe : describe.skip;

describeWithDb('analytics jobs against a database', () => {
  let pool: Pool;
  let posted: { url: string; body: any[] }[];
  let sync: AnalyticsSyncService;
  let daily: AnalyticsDailyService;

  const events = (name?: string) =>
    posted
      .filter((p) => p.url.endsWith('/import'))
      .flatMap((p) => p.body)
      .filter((e) => !name || e.event === name);
  const profileOps = () =>
    posted.filter((p) => p.url.endsWith('/engage')).flatMap((p) => p.body);
  const one = (name: string, match: (props: any) => boolean) => {
    const found = events(name).filter((e) => match(e.properties));
    expect(found).toHaveLength(1);
    return found[0].properties;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await pool.query(
      readFileSync(join(__dirname, '__fixtures__', 'kpi.sql'), 'utf8'),
    );
    const http: any = {
      post: (target: string, body: any[]) => {
        posted.push({ url: target, body });
        return of(
          target.endsWith('/engage')
            ? { status: 200, data: { status: 1, error: null } }
            : {
                status: 200,
                data: {
                  code: 200,
                  num_records_imported: body.length,
                  status: 'OK',
                },
              },
        );
      },
      get: () => of({ status: 200 }),
    };
    const config: AnalyticsConfig = {
      ...readAnalyticsConfig({}),
      enabled: true,
      projectId: 'test-project',
      projectToken: 'test-token',
      serviceAccountUsername: 'sa',
      serviceAccountSecret: 'secret',
    };
    const publisher = new MixpanelPublisher(http, pool, config);
    const runner = new AnalyticsRunner(pool, http);
    sync = new AnalyticsSyncService(pool, config, publisher, runner);
    daily = new AnalyticsDailyService(pool, config, publisher, runner);
  });

  beforeEach(() => {
    posted = [];
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('the history import judges and sends every event once', async () => {
    await sync.sync({ backfill: true });

    // Every ended post, E_started not.
    expect(
      events('Event Ended')
        .map((e) => e.properties.postId)
        .sort(),
    ).toEqual([
      'A_arrival',
      'B_rating',
      'C_hostonly',
      'D_twopeople',
      'F_big',
      'H_ticketed',
      'J_old',
      'K_recent',
      'O_lapsed',
      'P_deleted',
      'Q_premigration',
    ]);
    expect(
      events('Real Event')
        .map((e) => e.properties.postId)
        .sort(),
    ).toEqual([
      'A_arrival',
      'B_rating',
      'F_big',
      'H_ticketed',
      'J_old',
      'K_recent',
      'O_lapsed',
      'P_deleted',
      'Q_premigration',
    ]);

    const realA = one('Real Event', (p) => p.postId === 'A_arrival');
    expect(realA).toMatchObject({
      confirmedBy: 'guest_arrival',
      ruleVersion: 1,
      eventCity: 'Sofia',
      eventCountry: 'Bulgaria',
      clubId: 'club-1',
      isClubEvent: true,
      isPaid: true,
      price: 5.11,
      hostRole: 'PARTNER',
      hostedRealEventNumber: 6,
      isFirstHostedRealEvent: false,
      finalizedOnDelete: false,
    });
    expect(one('Real Event', (p) => p.postId === 'B_rating').confirmedBy).toBe(
      'guest_rating',
    );
    expect(one('Real Event', (p) => p.postId === 'H_ticketed')).toMatchObject({
      isPaid: true,
      price: 0,
    });
    // Real Event is 5 seconds after the start, so funnels don't mistake Event Ended for the next step.
    const endedA = events('Event Ended').find(
      (e) => e.properties.postId === 'A_arrival',
    );
    const realAEvent = events('Real Event').find(
      (e) => e.properties.postId === 'A_arrival',
    );
    expect(realAEvent.properties.time - endedA.properties.time).toBe(5000);

    // Attendances: K_recent and P_deleted are inside the 24-hour wait; ud is deleted.
    const attended = events('Real Event Attended').map(
      (e) => `${e.properties.postId}:${e.properties.distinct_id}`,
    );
    expect(attended.sort()).toEqual([
      'A_arrival:u0',
      'A_arrival:u1',
      'A_arrival:u2',
      'B_rating:u0',
      'B_rating:u6',
      'F_big:u0',
      'F_big:u11',
      'F_big:u13',
      'H_ticketed:u0',
      'H_ticketed:u1',
      'J_old:u0',
      'J_old:u1',
      'J_old:u2',
      'O_lapsed:u0',
      'O_lapsed:u30',
      'O_lapsed:u31',
    ]);
    // u1: J_old, then H_ticketed 34 days later, then A_arrival.
    expect(
      one(
        'Real Event Attended',
        (p) => p.postId === 'J_old' && p.distinct_id === 'u1',
      ),
    ).toMatchObject({
      realEventNumber: 1,
      isFirstRealEvent: true,
      isReturning: false,
    });
    const u1AtH = one(
      'Real Event Attended',
      (p) => p.postId === 'H_ticketed' && p.distinct_id === 'u1',
    );
    expect(u1AtH).toMatchObject({
      realEventNumber: 2,
      isFirstRealEvent: false,
      isReturning: true,
      attendedVia: 'arrived',
    });
    expect(u1AtH.daysSincePrevRealEvent).toBeGreaterThanOrEqual(34);
    expect(u1AtH.daysSincePrevRealEvent).toBeLessThanOrEqual(35);
    expect(u1AtH.daysSincePrevRealEvent).not.toBeUndefined();
    expect(
      one(
        'Real Event Attended',
        (p) => p.postId === 'A_arrival' && p.distinct_id === 'u1',
      ),
    ).toMatchObject({
      isClubMember: true,
      ticketPrice: 5.11,
      homeCity: 'Sofia',
      userRole: 'NORMAL',
    });
    expect(
      one(
        'Real Event Attended',
        (p) => p.postId === 'A_arrival' && p.distinct_id === 'u2',
      ),
    ).toMatchObject({ attendedVia: 'likes', isClubMember: false });
    expect(
      one(
        'Real Event Attended',
        (p) => p.postId === 'F_big' && p.distinct_id === 'u13',
      ),
    ).toMatchObject({ attendedVia: 'likes' });
    expect(
      one(
        'Real Event Attended',
        (p) => p.postId === 'A_arrival' && p.distinct_id === 'u0',
      ),
    ).toMatchObject({ role: 'host', attendedVia: 'host', realEventNumber: 6 });

    // Summaries wait 72 hours: A_arrival, K_recent and P_deleted are too recent.
    expect(
      events('Event Summary')
        .map((e) => e.properties.postId)
        .sort(),
    ).toEqual([
      'B_rating',
      'C_hostonly',
      'D_twopeople',
      'F_big',
      'H_ticketed',
      'J_old',
      'O_lapsed',
    ]);
    expect(one('Event Summary', (p) => p.postId === 'B_rating')).toMatchObject({
      isReal: true,
      guestsJoined: 3,
      guestsRated: 1,
      guestsAttended: 1,
      avgRating: 4,
      peopleCount: 4,
    });
    expect(
      one('Event Summary', (p) => p.postId === 'C_hostonly'),
    ).toMatchObject({ isReal: false, guestsAttended: 0 });

    // Payments: ch_3 was never captured.
    expect(
      events('Payment Succeeded').map((e) => e.properties.$insert_id).length,
    ).toBe(3);
    expect(
      one('Payment Succeeded', (p) => p.distinct_id === 'u1'),
    ).toMatchObject({
      paymentType: 'ticket',
      amountEur: 5.11,
      togedaFeeEur: 0.26,
      postId: 'A_arrival',
      isFirstPayment: true,
    });
    expect(
      one('Payment Succeeded', (p) => p.distinct_id === 'u5'),
    ).toMatchObject({
      paymentType: 'club_subscription',
      amountEur: 5,
      togedaFeeEur: 0.25,
      clubId: 'club-1',
      tierName: 'Gold',
    });
    expect(
      one('Payment Refunded', (p) => p.distinct_id === 'u2'),
    ).toMatchObject({
      paymentType: 'ticket',
      amountEur: 5.11,
      togedaFeeEur: 0.26,
      postId: 'A_arrival',
    });
    // u6's cancellation was revoked and ud is deleted.
    expect(one('Club Subscription Canceled', () => true)).toMatchObject({
      distinct_id: 'u5',
      cancelReason: 'member_canceled',
      tierName: 'Gold',
      monthlyPriceEur: 5,
      daysSubscribed: 39,
    });

    // Types: numbers and booleans, not strings; insert IDs are 32 hex characters.
    for (const e of events()) {
      expect(e.properties.$insert_id).toMatch(/^[0-9a-f]{32}$/);
      expect(typeof e.properties.time).toBe('number');
    }
    expect(typeof realA.isPaid).toBe('boolean');
    expect(typeof realA.peopleCount).toBe('number');

    // Profiles follow the attendances.
    const u1Profile = profileOps().find(
      (op) => op.$distinct_id === 'u1' && op.$set,
    );
    expect(u1Profile.$set).toMatchObject({
      lifetimeRealEvents: 3,
      lifecycleStatus: 'active',
      homeCity: 'Sofia',
    });
  });

  it('a second run sends nothing', async () => {
    await sync.sync();
    expect(events()).toHaveLength(0);
  });

  it('the daily job sends lapses, lifecycle, the snapshot and deletes deleted profiles, once', async () => {
    await daily.daily({ backfill: true, homeCities: true });

    // O_lapsed was 120 days ago: u30 and u31 are at risk and churned; the host u0 was at risk between
    // O_lapsed and J_old (79 days).
    const lapses = events()
      .filter((e) => ['User At Risk', 'User Churned'].includes(e.event))
      .map((e) => `${e.event}:${e.properties.distinct_id}`)
      .sort();
    expect(lapses).toEqual([
      'User At Risk:u0',
      'User At Risk:u30',
      'User At Risk:u31',
      'User Churned:u30',
      'User Churned:u31',
    ]);
    const churn = one('User Churned', (p) => p.distinct_id === 'u30');
    expect(churn).toMatchObject({
      lifetimeRealEvents: 1,
      everHosted: false,
      ruleVersion: 1,
    });
    expect(events('Host Churned')).toHaveLength(0);

    const snapshots = events('Daily Snapshot');
    expect(snapshots.map((e) => e.properties.scope).sort()).toEqual([
      'all',
      'city',
    ]);
    expect(
      snapshots.find((e) => e.properties.scope === 'all').properties,
    ).toMatchObject({
      distinct_id: 'system',
      totalClubs: 1,
      activePayingMembers: 1,
      churnedUsers: 2,
    });

    const ops = profileOps();
    expect(
      ops.find((op) => op.$distinct_id === 'u30' && op.$set?.lifecycleStatus)
        .$set.lifecycleStatus,
    ).toBe('churned');
    expect(
      ops.find((op) => op.$distinct_id === 'u35' && op.$set?.lifecycleStatus)
        .$set.lifecycleStatus,
    ).toBe('new');
    expect(ops.filter((op) => op.$delete).map((op) => op.$distinct_id)).toEqual(
      ['ud'],
    );

    posted = [];
    await daily.daily({ backfill: true, homeCities: true });
    expect(events().filter((e) => e.event !== 'Daily Snapshot')).toHaveLength(
      0,
    );
    expect(profileOps()).toHaveLength(0);
  });

  it('deleting an account judges its ended events first and removes its ID', async () => {
    const handler = new UserDeleteEventHandler(
      pool,
      {} as any,
      { sendHtmlEmail: jest.fn() } as any,
    );
    await handler.handle(
      JSON.stringify(JSON.stringify({ userId: 'u40', timestamp: Date.now() })),
    );

    const {
      rows: [event],
    } = await pool.query(
      `SELECT * FROM analytics_event WHERE post_id = 'P_deleted'`,
    );
    expect(event.host_id).not.toBe('u40');
    expect(event.finalized_on_delete).toBe(true);
    expect(event.deleted_at).not.toBeNull();
    const { rows: attendance } = await pool.query(
      `SELECT user_id, attended_via FROM analytics_attendance WHERE post_id = 'P_deleted' ORDER BY attended_via`,
    );
    expect(attendance.map((r) => r.attended_via)).toEqual([
      'arrived',
      'host',
      'likes',
    ]);
    expect(attendance.map((r) => r.user_id)).not.toContain('u40');
    const { rows: leftover } = await pool.query(
      `SELECT insert_key FROM analytics_sent WHERE strpos(insert_key, 'u40') > 0`,
    );
    expect(leftover).toHaveLength(0);

    // The next run sends the guests' attendances, not the deleted host's.
    await sync.sync();
    expect(
      events('Real Event Attended')
        .map((e) => e.properties.distinct_id)
        .sort(),
    ).toEqual(['u32', 'u33']);
    expect(one('Event Summary', (p) => p.postId === 'P_deleted')).toMatchObject(
      { finalizedOnDelete: true },
    );
  });
  it('an account deleted before the api migration is live is still cleaned up, without the analytics steps', async () => {
    // As if the api release with the KPI tracking migration were not deployed yet.
    await pool.query(
      'ALTER FUNCTION finalize_analytics_event(varchar, interval) RENAME TO finalize_analytics_event_hidden',
    );
    try {
      const handler = new UserDeleteEventHandler(
        pool,
        {} as any,
        { sendHtmlEmail: jest.fn() } as any,
      );
      await handler.handle(
        JSON.stringify(
          JSON.stringify({ userId: 'u39', timestamp: Date.now() }),
        ),
      );
    } finally {
      await pool.query(
        'ALTER FUNCTION finalize_analytics_event_hidden(varchar, interval) RENAME TO finalize_analytics_event',
      );
    }

    const {
      rows: [user],
    } = await pool.query(
      `SELECT is_deleted, email FROM user_info WHERE id = 'u39'`,
    );
    expect(user).toEqual({ is_deleted: true, email: 'deletedEmail' });
    const { rows: posts } = await pool.query(
      `SELECT id FROM post WHERE id = 'Q_premigration'`,
    );
    expect(posts).toHaveLength(0);
    // The analytics steps were skipped: nothing judged on delete, nothing anonymized.
    const {
      rows: [event],
    } = await pool.query(
      `SELECT host_id, finalized_on_delete FROM analytics_event WHERE post_id = 'Q_premigration'`,
    );
    expect(event).toEqual({ host_id: 'u39', finalized_on_delete: false });
  });
});
