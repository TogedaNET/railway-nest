// src/jobs/feed.jobs.ts
import { Injectable, Logger, Inject } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Pool } from 'pg';
import * as ngeohash from 'ngeohash';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { v4 as uuidv4 } from 'uuid';
import * as dayjs from 'dayjs';
import { RedisClientType } from 'redis';
import { SesService } from '../ses/ses.service';
import {
  PostCreatedEventHandler,
  PostBoostedEventHandler,
  PaymentIntentSucceededEventHandler,
  UserFinalizeSignUpEventHandler,
  UserUpdateFeedEventHandler,
  UserDeleteEventHandler,
  UserBatchDeleteEventHandler,
  ClubCreatedEventHandler,
} from './event-handlers';
import { DELETED_EMAIL } from './event-handlers/user-delete-event.handler';

// Type for Mixpanel Engage API response
interface MixpanelEngageUser {
  $distinct_id: string;
  $properties: {
    $name?: string;
    $user_id?: string;
    $last_seen?: string;
    [key: string]: any;
  };
}
interface MixpanelEngageResponse {
  results: MixpanelEngageUser[];
  page: number;
  session_id: string;
  page_size: number;
  total: number;
  status: string;
  computed_at: string;
}

const ONE_DAY_IN_SECONDS = 60 * 60 * 24;

// Mixpanel cohort fetch limits (see fetchAllMixpanelCohortUsers).
export const MIXPANEL_CACHE_TTL_MS = 15 * 60 * 1000;
export const MIXPANEL_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
export const MIXPANEL_MAX_PAGES = 1000;
export const MIXPANEL_MAX_RATE_LIMIT_RETRIES = 2;
export const MIXPANEL_RATE_LIMIT_WAIT_MS = 60 * 1000;

// Most users one pending-deletion sweep cleans up (see sweepPendingUserDeletions).
export const PENDING_DELETION_SWEEP_LIMIT = 50;

@Injectable()
export class FeedJobsService {
  private readonly logger = new Logger(FeedJobsService.name, {
    timestamp: true,
  });
  private readonly pgPool: Pool;
  private isRunning = false;
  private isRunning2 = false;
  private isRunning3 = false;
  private isSweepingDeletions = false;
  private redisSubscriber: RedisClientType<any, any>;
  private mixpanelCache: { userIds: string[]; fetchedAt: number } | null = null;
  private mixpanelInFlight: Promise<string[]> | null = null;
  private mixpanelLastFailureAt = 0;

  // Event handlers
  private postCreatedHandler: PostCreatedEventHandler;
  private postBoostedHandler: PostBoostedEventHandler;
  private paymentIntentSucceededHandler: PaymentIntentSucceededEventHandler;
  private userFinalizeSignUpHandler: UserFinalizeSignUpEventHandler;
  private userUpdateFeedHandler: UserUpdateFeedEventHandler;
  private userDeleteHandler: UserDeleteEventHandler;
  private userBatchDeleteHandler: UserBatchDeleteEventHandler;
  private clubCreatedHandler: ClubCreatedEventHandler;

  constructor(
    private readonly httpService: HttpService,
    @Inject('REDIS_CLIENT')
    private readonly redisClient: RedisClientType<any, any>,
    private readonly sesService: SesService
  ) {
    this.pgPool = new Pool({
      host: process.env.POSTGRESHOST,
      port: +process.env.POSTGRESPORT,
      user: process.env.POSTGRESUSER,
      password: process.env.POSTGRESPASSWORD,
      database: process.env.POSTGRESDB,
      ssl: true,
    });

    // Initialize event handlers
    this.postCreatedHandler = new PostCreatedEventHandler(this);
    this.postBoostedHandler = new PostBoostedEventHandler(this.pgPool, this.redisClient, this.sesService, this);
    this.paymentIntentSucceededHandler = new PaymentIntentSucceededEventHandler(this.pgPool, this.sesService);
    this.userFinalizeSignUpHandler = new UserFinalizeSignUpEventHandler(this.pgPool, this.sesService);
    this.userUpdateFeedHandler = new UserUpdateFeedEventHandler(this);
    this.userDeleteHandler = new UserDeleteEventHandler(this.pgPool, this.redisClient, this.sesService);
    this.userBatchDeleteHandler = new UserBatchDeleteEventHandler(this.pgPool, this.redisClient);
    this.clubCreatedHandler = new ClubCreatedEventHandler(this);

    this.initRedisSubscriber();
  }

  private async initRedisSubscriber() {
    // node-redis v4+ requires a separate client for pub/sub
    this.redisSubscriber = this.redisClient.duplicate();
    this.redisSubscriber.on('error', (err) =>
      this.logger.error('Redis Subscriber Error for pub/sub', err),
    );
    await this.redisSubscriber.connect();

    // Subscribe to events using dedicated handlers. A handler that throws must not take the
    // process down: an unhandled rejection kills Node, and every event published while it
    // restarts is lost (pub/sub does not queue).
    const on = (channel: string, handler: { handle(message: string): Promise<void> }) =>
      this.redisSubscriber.subscribe(channel, (message) =>
        handler.handle(message).catch((err) =>
          this.logger.error(`Unhandled error in ${channel} handler`, err),
        ),
      );
    await on('post.created', this.postCreatedHandler);
    await on('post.boosted', this.postBoostedHandler);
    await on('paymentIntent.succeeded', this.paymentIntentSucceededHandler);
    await on('user.finalizeSignUp', this.userFinalizeSignUpHandler);
    await on('user.updateFeed', this.userUpdateFeedHandler);
    await on('user.delete', this.userDeleteHandler);
    // TODO remove this subscbriber, not needed
    await on('user.batchDelete', this.userBatchDeleteHandler);
    await on('club.created', this.clubCreatedHandler);

    this.logger.log('Subscribed to Redis channel: post.created');
    this.logger.log('Subscribed to Redis channel: post.boosted');
    this.logger.log('Subscribed to Redis channel: paymentIntent.succeeded');
    this.logger.log('Subscribed to Redis channel: user.finalizeSignUp');
    this.logger.log('Subscribed to Redis channel: user.updateFeed');
    this.logger.log('Subscribed to Redis channel: user.delete');
    this.logger.log('Subscribed to Redis channel: user.batchDelete');
    this.logger.log('Subscribed to Redis channel: club.created');
  }

  /**
   * Safety net for lost user.delete events. The API marks a user is_deleted before it deletes the
   * Cognito login and publishes user.delete; the cleanup then anonymizes the email. A user that
   * is deleted but still has a real email therefore never got cleaned up (event lost while this
   * service was down, or the cleanup failed), so run it again.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async sweepPendingUserDeletions() {
    if (this.isSweepingDeletions) return;
    this.isSweepingDeletions = true;
    try {
      const { rows } = await this.pgPool.query(
        `SELECT id FROM user_info
         WHERE is_deleted AND email IS DISTINCT FROM $1
         LIMIT ${PENDING_DELETION_SWEEP_LIMIT}`,
        [DELETED_EMAIL],
      );
      if (rows.length) {
        this.logger.warn(`Found ${rows.length} deleted users not cleaned up yet; cleaning up`);
      }
      for (const { id } of rows) {
        try {
          await this.userDeleteHandler.handle(
            JSON.stringify(JSON.stringify({ userId: id, timestamp: Date.now(), source: 'sweep' })),
          );
        } catch (err) {
          this.logger.error(`Pending deletion cleanup failed for user ${id}`, err);
        }
      }
    } catch (err) {
      this.logger.error('sweepPendingUserDeletions failed', err);
    } finally {
      this.isSweepingDeletions = false;
    }
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async updateTrendingPosts() {
    if (this.isRunning) {
      this.logger.warn(
        'updateTrendingPosts skipped: previous run still in progress',
      );
      return;
    }
    this.isRunning = true;
    try {
      this.logger.log('updateTrendingPosts called');

      // 1. Fetch all posts with status 'NOT_STARTED' or 'HAS_STARTED', creation date, user_id, user_role, and participant count
      const { rows: posts } = await this.pgPool.query(
        `SELECT p.id, p.latitude, p.longitude, p.created_at, p.user_id, ui.user_role, 
                COUNT(pp.id) AS participant_count,
                ST_Y(p.user_current_location::geometry) as current_lat, 
                ST_X(p.user_current_location::geometry) as current_lon
         FROM post p
         JOIN user_info ui ON p.user_id = ui.id
         LEFT JOIN post_participant pp ON p.id = pp.post_id
         WHERE p.status IN ('NOT_STARTED', 'HAS_STARTED')
         GROUP BY p.id, p.latitude, p.longitude, p.created_at, p.user_id, ui.user_role`,
      );

      // 2. Cluster posts by geohash (precision 3 ≈ 156km, 2 ≈ 625km, adjust as needed)
      const precision = 2; // ~625km, use 3 for smaller clusters
      const clusters: Record<
        string,
        {
          id: string;
          latitude: number;
          longitude: number;
          created_at: string;
          user_id: number;
          user_role: string;
          participant_count: number;
        }[]
      > = {};

      for (const post of posts) {
        if (post.latitude == null || post.longitude == null) continue;
        const hash = ngeohash.encode(post.latitude, post.longitude, precision);
        if (!clusters[hash]) clusters[hash] = [];
        clusters[hash].push(post);
      }

      // todo could be improved to not get all boosted posts?
      const boostedIds = await this.getBoostedPostsFromRedis();

      // Fetch view counts for ALL posts once instead of per-cluster.
      // `analytics:post:views` is a global hash, so one hmGet covers every cluster.
      const allPostIds = posts.map((post) => post.id);
      const viewCountMap: Record<string, number> = {};
      if (allPostIds.length !== 0) {
        const viewCounts = await this.redisClient.hmGet(
          'analytics:post:views',
          allPostIds,
        );
        allPostIds.forEach((postId, index) => {
          viewCountMap[postId] = Number(viewCounts[index]) || 0;
        });
      }

      // 3. For each cluster, score posts by timing, partner boost, and popularity, and store top 500 in Redis
      // Also add all trending posts to a global geospatial index with TTL
      const geoKey = 'trending:geoindex';
      // Accumulate geo + score members across all clusters so they can be
      // written with a single geoAdd/zAdd instead of two round trips per post.
      const geoMembers: Array<{
        longitude: number;
        latitude: number;
        member: string;
      }> = [];
      const scoreMembers: Array<{ score: number; value: string }> = [];
      for (const [clusterHash, clusterPosts] of Object.entries(clusters)) {
        // get travel events created from inside this cluster.
        const travelPosts = posts.filter(post => {
          if (!post.current_lat || !post.current_lon) return false;
          const hash = ngeohash.encode(post.current_lat, post.current_lon, precision);
          if (hash === clusterHash) return true;
          return false;

        });
        const postsCombined = new Set([...clusterPosts, ...travelPosts]);

        const scored = Array.from(postsCombined).map((post) => {
          const daysSinceCreated = Math.abs(
            dayjs().diff(dayjs(post.created_at), 'day'),
          );
          const timingScore = 50 / (daysSinceCreated + 1);
          const boostedBonus = boostedIds.has(String(post.id)) ? 2 : 1;
          // Popularity score: number of participants
          const participantCount = Number(post.participant_count) || 0;
          const viewCount = viewCountMap[post.id] || 0;
          const popularityScore = Math.min((participantCount * 0.5) + (viewCount * 0.02), 50);
          return {
            ...post,
            score: (timingScore + popularityScore) * boostedBonus,
          };
        });
        // Sort by score descending and take top 500
        const top = scored.sort((a, b) => b.score - a.score).slice(0, 500);

        // Collect all posts in this cluster for the global geospatial index
        // and their score; the actual writes are batched after the loop.
        for (const post of top) {
          const lat = post.latitude;
          const lon = post.longitude;
          if (
            lon < -180 ||
            lon > 180 ||
            lat < -85.05112878 ||
            lat > 85.05112878
          ) {
            this.logger.warn(
              `Skipping geoAdd for post ${post.id}: out-of-range coordinates (${lat}, ${lon})`,
            );
            continue;
          }
          geoMembers.push({
            longitude: lon,
            latitude: lat,
            member: post.id.toString(),
          });
          scoreMembers.push({
            score: post.score,
            value: post.id.toString(),
          });
        }
      }

      // Write the geospatial index and scores in a single command each.
      if (geoMembers.length > 0) {
        await this.redisClient.geoAdd(geoKey, geoMembers);
      }
      if (scoreMembers.length > 0) {
        await this.redisClient.zAdd('trending:geoindex:scores', scoreMembers);
      }
      // Set TTL for the geospatial index key
      await this.redisClient.expire(geoKey, ONE_DAY_IN_SECONDS);

      this.logger.log('Trending posts updated in Redis by geohash clusters');
    } catch (error) {
      this.logger.error('Error in updateTrendingPosts', error);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Active-user cohort from Mixpanel. Every post/club event and the nightly crons call this,
   * so the result is cached, concurrent callers share one request, and after a failure
   * Mixpanel is left alone for a cooldown. Any error ends the fetch: this used to retry
   * immediately and forever, which flooded the logs when Mixpanel answered 403/429.
   */
  async fetchAllMixpanelCohortUsers(): Promise<string[]> {
    const now = Date.now();
    if (
      this.mixpanelCache &&
      now - this.mixpanelCache.fetchedAt < MIXPANEL_CACHE_TTL_MS
    ) {
      return [...this.mixpanelCache.userIds];
    }
    if (now - this.mixpanelLastFailureAt < MIXPANEL_FAILURE_COOLDOWN_MS) {
      throw new Error(
        'Mixpanel cohort fetch skipped: the last attempt failed less than 15 minutes ago',
      );
    }
    if (!this.mixpanelInFlight) {
      this.mixpanelInFlight = this.fetchMixpanelCohortUsersUncached()
        .then((userIds) => {
          this.mixpanelCache = { userIds, fetchedAt: Date.now() };
          return userIds;
        })
        .catch((error) => {
          this.mixpanelLastFailureAt = Date.now();
          throw error;
        })
        .finally(() => {
          this.mixpanelInFlight = null;
        });
    }
    return [...(await this.mixpanelInFlight)];
  }

  private async fetchMixpanelCohortUsersUncached(): Promise<string[]> {
    const apiKey = process.env.MIXPANEL_API_KEY;
    if (!apiKey) {
      throw new Error('MIXPANEL_API_KEY environment variable is not set');
    }

    const url = 'https://eu.mixpanel.com/api/query/engage?project_id=3497684';
    const headers = {
      accept: 'application/json',
      authorization: `Basic ${apiKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    };
    const data = 'filter_by_cohort={"id": 5666308}';

    const allUserIds: string[] = [];
    let page = 0;
    let session_id: string | undefined = undefined;

    for (let pagesFetched = 0; pagesFetched < MIXPANEL_MAX_PAGES; pagesFetched++) {
      let postData = data;
      if (session_id !== undefined) {
        postData += `&session_id=${session_id}&page=${page}`;
      }

      const body = await this.postMixpanelEngage(url, postData, headers);
      if (!body.results || body.results.length === 0) {
        return allUserIds;
      }
      allUserIds.push(...this.extractUserIdsFromMixpanelResponse(body));
      session_id = body.session_id;
      page = body.page + 1;
    }
    throw new Error(
      `Mixpanel cohort fetch stopped after ${MIXPANEL_MAX_PAGES} pages without reaching the end`,
    );
  }

  /** One engage request. Retries a 429 a couple of times after waiting; any other error is thrown. */
  private async postMixpanelEngage(
    url: string,
    postData: string,
    headers: Record<string, string>,
  ): Promise<MixpanelEngageResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await firstValueFrom(
          this.httpService.post<MixpanelEngageResponse>(url, postData, {
            headers,
            timeout: 30000,
          }),
        );
        if (response.status !== 200) {
          throw new Error(
            `Mixpanel API returned status ${response.status}: ${response.statusText}`,
          );
        }
        const body = response.data;
        if (!body || typeof body !== 'object') {
          throw new Error(
            'Invalid response from Mixpanel API: response is not an object',
          );
        }
        return body;
      } catch (error) {
        const status: number | undefined = error?.response?.status;
        if (status === 429 && attempt < MIXPANEL_MAX_RATE_LIMIT_RETRIES) {
          const retryAfterSeconds = Number(error.response.headers?.['retry-after']);
          const waitMs =
            Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
              ? retryAfterSeconds * 1000
              : MIXPANEL_RATE_LIMIT_WAIT_MS * (attempt + 1);
          this.logger.warn(
            `Mixpanel rate-limited the cohort fetch (429); retrying in ${Math.round(waitMs / 1000)}s`,
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        throw new Error(
          `Error fetching Mixpanel users${status ? ` (status ${status})` : ''}: ${error?.message}`,
        );
      }
    }
  }

  // Helper to extract user IDs from Mixpanel response
  extractUserIdsFromMixpanelResponse(
    response: MixpanelEngageResponse,
  ): string[] {
    return response.results.map(
      (user) => user.$properties.$user_id || user.$distinct_id,
    );
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async prePopulateAllActiveUsersFeeds() {
    if (this.isRunning2) {
      this.logger.warn(
        'prePopulateAllActiveUsersFeeds skipped: previous run still in progress',
      );
      return;
    }
    this.isRunning2 = true;
    this.logger.log('prePopulateAllActiveUsersFeeds called');
    try {
      const userIds = await this.fetchAllMixpanelCohortUsers();
      this.logger.log(`Active user IDs: ${userIds.length}`);
      await this.cachePersonalizedFeedForAllUsers(userIds);
      this.logger.log(`prePopulateAllActiveUsersFeeds finished`);
    } catch (error) {
      this.logger.error('Error in prePopulateAllActiveUsersFeeds', error);
    } finally {
      this.isRunning2 = false;
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async prePopulateAllActiveUsersClubFeeds() {
    if (this.isRunning3) {
      this.logger.warn(
        'prePopulateAllActiveUsersClubFeeds skipped: previous run still in progress',
      );
      return;
    }
    this.isRunning3 = true;
    this.logger.log('prePopulateAllActiveUsersClubFeeds called');
    try {
      const userIds = await this.fetchAllMixpanelCohortUsers();
      this.logger.log(`Active user IDs: ${userIds.length}`);
      await this.cachePersonalizedClubFeedForAllUsers(userIds);
      this.logger.log(`prePopulateAllActiveUsersClubFeeds finished`);
    } catch (error) {
      this.logger.error('Error in prePopulateAllActiveUsersClubFeeds', error);
    } finally {
      this.isRunning3 = false;
    }
  }

  async prePopulateUserFeedsInRange(postId: string) {
    this.logger.log('prePopulateUserFeedsInRange called');
    try {
      // Fetch post location and user_current_location
      const { rows: postRows } = await this.pgPool.query(
        'SELECT latitude, longitude, ST_Y(user_current_location::geometry) as current_lat, ST_X(user_current_location::geometry) as current_lon FROM post WHERE id = $1',
        [postId],
      );
      if (!postRows.length) {
        this.logger.warn(`Post not found for id: ${postId}`);
        return;
      }
      const postLat = postRows[0].latitude;
      const postLon = postRows[0].longitude;
      const postCurrentLat = postRows[0].current_lat;
      const postCurrentLon = postRows[0].current_lon;
      if (postLat == null || postLon == null) {
        this.logger.error(`Post ${postId} missing coordinates`);
        return;
      }
      const userIds = await this.fetchAllMixpanelCohortUsers();
      this.logger.log(`Users active: ${userIds.length}`);

      // Fetch user locations
      const { rows: users } = await this.pgPool.query(
        'SELECT id, COALESCE(ST_Y(user_last_known_location::geometry), latitude) as latitude, COALESCE(ST_X(user_last_known_location::geometry), longitude) as longitude FROM user_info WHERE id = ANY($1)',
        [userIds],
      );

      // Filter users within 500km of post location OR if post was created around user's current location
      const filteredUserIds = users
        .filter((u) => {
          if (u.latitude == null || u.longitude == null) return false;

          const distanceToPost = this.haversine(
            postLat,
            postLon,
            u.latitude,
            u.longitude,
          );

          // Include if within 500km of post location
          if (distanceToPost < 500) return true;

          // Include if post was created around user's current location (500km radius)
          if (postCurrentLat != null && postCurrentLon != null) {
            const distanceToUserCurrentLocation = this.haversine(
              postCurrentLat,
              postCurrentLon,
              u.latitude,
              u.longitude,
            );
            if (distanceToUserCurrentLocation < 500) {
              return true;
            }
          }

          return false;
        })
        .map((u) => u.id);
      this.logger.log(
        `Users within 500km or post created/boosted around number of users: ${filteredUserIds.length}`,
      );

      await this.cachePersonalizedFeedForAllUsers(filteredUserIds);
      this.logger.log(`prePopulateUserFeedsInRange finished`);
    } catch (error) {
      this.logger.error('Error in prePopulateUserFeedsInRange', error);
    }
  }

  // Haversine distance in km
  private haversine(lat1, lon1, lat2, lon2) {
    function toRad(x) {
      return (x * Math.PI) / 180;
    }
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  // Jaccard index
  private jaccard(setA: Set<any>, setB: Set<any>) {
    const intersection = new Set([...setA].filter((x) => setB.has(x)));
    const union = new Set([...setA, ...setB]);
    return union.size === 0 ? 0 : intersection.size / union.size;
  }

  async cachePersonalizedFeedForAllUsers(userIds: string[]) {
    // 1. Fetch all user info, interests, friends, clubs
    const { rows: users } = await this.pgPool.query(
      `
      SELECT id, 
             COALESCE(ST_Y(user_last_known_location::geometry), latitude) as latitude, 
             COALESCE(ST_X(user_last_known_location::geometry), longitude) as longitude 
      FROM user_info 
      WHERE id = ANY($1)
    `,
      [userIds],
    );
    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));

    // Interests
    const { rows: userInterests } = await this.pgPool.query(
      `
      SELECT user_id, interest_id FROM user_interests WHERE user_id = ANY($1)
    `,
      [userIds],
    );
    const userInterestMap = {};
    for (const { user_id, interest_id } of userInterests) {
      if (!userInterestMap[user_id]) userInterestMap[user_id] = new Set();
      userInterestMap[user_id].add(interest_id);
    }

    // Friends
    const { rows: userFriends } = await this.pgPool.query(
      `
      SELECT user_id, friend_id FROM user_friends WHERE user_id = ANY($1)
    `,
      [userIds],
    );
    const userFriendMap = {};
    for (const { user_id, friend_id } of userFriends) {
      if (!userFriendMap[user_id]) userFriendMap[user_id] = new Set();
      userFriendMap[user_id].add(friend_id);
    }

    // Clubs
    const { rows: userClubs } = await this.pgPool.query(
      `
      SELECT user_id, club_id FROM club_member WHERE user_id = ANY($1)
    `,
      [userIds],
    );
    const userClubMap = {};
    for (const { user_id, club_id } of userClubs) {
      if (!userClubMap[user_id]) userClubMap[user_id] = new Set();
      userClubMap[user_id].add(club_id);
    }

    // 2. Fetch all posts and their data
    const { rows: allPosts } = await this.pgPool.query(`
      SELECT p.id, p.latitude, p.longitude, p.created_at, p.user_id, ui.user_role, p.club_id,
             COUNT(pp.id) AS participant_count,
             ST_Y(p.user_current_location::geometry) as current_lat,
             ST_X(p.user_current_location::geometry) as current_lon
      FROM post p
      JOIN user_info ui ON p.user_id = ui.id
      LEFT JOIN post_participant pp ON p.id = pp.post_id
      WHERE p.status IN ('NOT_STARTED', 'HAS_STARTED')
      GROUP BY p.id, p.latitude, p.longitude, p.created_at, p.user_id, ui.user_role, p.club_id, p.user_current_location
    `);

    // Only the posts we actually scored matter for the interest/participant
    // maps below, so scope these reads to those IDs instead of scanning the
    // entire post_interests / post_participant tables.
    const allPostIds = allPosts.map((p) => p.id);

    // Post interests
    const { rows: postInterests } = await this.pgPool.query(
      `SELECT post_id, interest_id FROM post_interests WHERE post_id = ANY($1)`,
      [allPostIds],
    );
    const postInterestMap = {};
    for (const { post_id, interest_id } of postInterests) {
      if (!postInterestMap[post_id]) postInterestMap[post_id] = new Set();
      postInterestMap[post_id].add(interest_id);
    }

    // Post participants
    const { rows: postParticipants } = await this.pgPool.query(
      `SELECT post_id, user_id FROM post_participant WHERE post_id = ANY($1)`,
      [allPostIds],
    );
    const postParticipantMap = {};
    for (const { post_id, user_id } of postParticipants) {
      if (!postParticipantMap[post_id]) postParticipantMap[post_id] = new Set();
      postParticipantMap[post_id].add(user_id);
    }

    const redisOps: Array<{ key: string; value: any }> = [];

    // Read boosted post keys once and build a Set of boosted IDs
    let boostedIds = await this.getBoostedPostsFromRedis();

    // Fetch view counts for ALL posts once. `analytics:post:views` is a global
    // hash (counts are not per-user), so the previous per-user hmGet inside the
    // loop was a redundant Redis round trip for every user in the rebuild.
    const viewCountMap: Record<string, number> = {};
    if (allPostIds.length !== 0) {
      const viewCounts = await this.redisClient.hmGet(
        'analytics:post:views',
        allPostIds,
      );
      allPostIds.forEach((postId, index) => {
        viewCountMap[postId] = Number(viewCounts[index]) || 0;
      });
    }

    // 3. For each user, score only posts within 500km (concurrently)
    for (const userId of userIds) {
      const user = userMap[userId];
      if (!user) continue;
      const userLat = user.latitude;
      const userLon = user.longitude;
      const userInterestsSet = userInterestMap[userId] || new Set();
      const userFriendsSet = userFriendMap[userId] || new Set();
      const userClubsSet = userClubMap[userId] || new Set();

      // Filter posts within 500km
      const nearbyPosts = allPosts.filter((post) => {
        const distance = this.haversine(
          userLat,
          userLon,
          post.latitude,
          post.longitude,
        );
        return distance < 500;
      });

      const nearbyCreatedPosts = allPosts.filter((post) => {
        if (post.current_lat && post.current_lon) {
          const distance = this.haversine(
            userLat,
            userLon,
            post.current_lat,
            post.current_lon,
          );
          return distance < 500
        }
        return false;
      });

      const postsCombined = Array.from(new Set([...nearbyPosts, ...nearbyCreatedPosts]));

      const scoredPosts = postsCombined.map((post) => {

        let distance = this.haversine(
          userLat,
          userLon,
          post.latitude,
          post.longitude,
        );
        if (distance > 500 && post.current_lat && post.current_lon) { // travel post
          distance = Math.min(500, this.haversine(
            userLat,
            userLon,
            post.current_lat,
            post.current_lon,
          ));
        }
        const locationScore = Math.max(0, 20 - (distance / 500) * 20);

        // Timing score
        const daysSinceCreated = Math.abs(
          dayjs().diff(dayjs(post.created_at), 'day'),
        );
        const timingScore = 20 / (daysSinceCreated + 1);

        const participantCount = Number(post.participant_count) || 0;
        const viewCount = viewCountMap[post.id] || 0;
        const popularityScore = Math.min((participantCount * 0.5) + (viewCount * 0.02), 10);

        // Jaccard index for interests
        const postInterestsSet = postInterestMap[post.id] || new Set();
        const jaccardScore = this.jaccard(userInterestsSet, postInterestsSet) * 10;

        // Friend with owner
        const friendWithOwnerScore = userFriendsSet.has(post.user_id) ? 15 : 0;

        // Friends with participants
        const postParticipantsSet = postParticipantMap[post.id] || new Set();
        const friendsWithParticipantsScore = Math.min([...postParticipantsSet].filter(
          (pid) => userFriendsSet.has(pid),
        ).length, 15);

        // Participant of club
        const clubParticipantScore =
          post.club_id && userClubsSet.has(post.club_id) ? 15 : 0;

        // Boost factors
        const boostedBonus = boostedIds.has(String(post.id)) ? 2 : 1;

        // Final score (tune weights as needed)
        const score =
          (locationScore +
            timingScore +
            popularityScore +
            jaccardScore +
            friendWithOwnerScore +
            friendsWithParticipantsScore +
            clubParticipantScore) * boostedBonus;

        return { postId: post.id, score };
      });

      // Sort and take top N (e.g., 500)
      const top = scoredPosts.sort((a, b) => b.score - a.score).slice(0, 500);

      // Store in Redis
      const redisKey = `personalized:feed:${userId}`;
      const now = Date.now();
      const feedObj = {
        post_ids: top.map((p) => p.postId),
        version: uuidv4(), // or increment a version counter
        created_at: now,
        total_posts: top.length,
      };
      redisOps.push({
        key: redisKey,
        value: feedObj,
      });
    }
    const pipeline = this.redisClient.multi();
    for (const op of redisOps) {
      pipeline.set(op.key, JSON.stringify(op.value), { EX: 60 * 60 * 24 * 3 }); // 3 days ttl
    }
    await pipeline.exec();
  }

  async prePopulateClubFeedsInRange(clubId: string) {
    this.logger.log('prePopulateClubFeedsInRange called');
    try {
      const { rows: clubRows } = await this.pgPool.query(
        'SELECT latitude, longitude FROM club WHERE id = $1',
        [clubId],
      );
      if (!clubRows.length) {
        this.logger.warn(`Club not found for id: ${clubId}`);
        return;
      }
      const clubLat = clubRows[0].latitude;
      const clubLon = clubRows[0].longitude;
      if (clubLat == null || clubLon == null) {
        this.logger.error(`Club ${clubId} missing coordinates`);
        return;
      }

      const userIds = await this.fetchAllMixpanelCohortUsers();
      this.logger.log(`Users active: ${userIds.length}`);

      const { rows: users } = await this.pgPool.query(
        'SELECT id, COALESCE(ST_Y(user_last_known_location::geometry), latitude) as latitude, COALESCE(ST_X(user_last_known_location::geometry), longitude) as longitude FROM user_info WHERE id = ANY($1)',
        [userIds],
      );

      const filteredUserIds = users
        .filter((u) => {
          if (u.latitude == null || u.longitude == null) return false;
          return this.haversine(clubLat, clubLon, u.latitude, u.longitude) < 500;
        })
        .map((u) => u.id);

      this.logger.log(`Users within 500km of club: ${filteredUserIds.length}`);
      await this.cachePersonalizedClubFeedForAllUsers(filteredUserIds);
      this.logger.log(`prePopulateClubFeedsInRange finished`);
    } catch (error) {
      this.logger.error('Error in prePopulateClubFeedsInRange', error);
    }
  }

  async cachePersonalizedClubFeedForAllUsers(userIds: string[]) {
    // 1. Fetch user locations
    const { rows: users } = await this.pgPool.query(
      `
      SELECT id,
             COALESCE(ST_Y(user_last_known_location::geometry), latitude) as latitude,
             COALESCE(ST_X(user_last_known_location::geometry), longitude) as longitude
      FROM user_info
      WHERE id = ANY($1)
    `,
      [userIds],
    );
    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));

    // User interests
    const { rows: userInterests } = await this.pgPool.query(
      `SELECT user_id, interest_id FROM user_interests WHERE user_id = ANY($1)`,
      [userIds],
    );
    const userInterestMap: Record<string, Set<string>> = {};
    for (const { user_id, interest_id } of userInterests) {
      if (!userInterestMap[user_id]) userInterestMap[user_id] = new Set();
      userInterestMap[user_id].add(interest_id);
    }

    // User friends
    const { rows: userFriends } = await this.pgPool.query(
      `SELECT user_id, friend_id FROM user_friends WHERE user_id = ANY($1)`,
      [userIds],
    );
    const userFriendMap: Record<string, Set<string>> = {};
    for (const { user_id, friend_id } of userFriends) {
      if (!userFriendMap[user_id]) userFriendMap[user_id] = new Set();
      userFriendMap[user_id].add(friend_id);
    }

    // 2. Fetch all public clubs with member count
    const { rows: allClubs } = await this.pgPool.query(`
      SELECT c.id, c.latitude, c.longitude, c.created_at,
             COUNT(cm.user_id) AS member_count
      FROM club c
      LEFT JOIN club_member cm ON c.id = cm.club_id
      WHERE c.accessibility = 'PUBLIC'
      GROUP BY c.id, c.latitude, c.longitude, c.created_at
    `);

    // Only the public clubs we just fetched are scored below, so scope the
    // interest/member reads to those IDs instead of scanning the entire
    // club_interests / club_member tables.
    const allClubIds = allClubs.map((c) => c.id);

    // Club interests
    const { rows: clubInterests } = await this.pgPool.query(
      `SELECT club_id, interest_id FROM club_interests WHERE club_id = ANY($1)`,
      [allClubIds],
    );
    const clubInterestMap: Record<string, Set<string>> = {};
    for (const { club_id, interest_id } of clubInterests) {
      if (!clubInterestMap[club_id]) clubInterestMap[club_id] = new Set();
      clubInterestMap[club_id].add(interest_id);
    }

    // Club members (for friend-in-club scoring)
    const { rows: clubMembers } = await this.pgPool.query(
      `SELECT club_id, user_id FROM club_member WHERE club_id = ANY($1)`,
      [allClubIds],
    );
    const clubMemberMap: Record<string, Set<string>> = {};
    for (const { club_id, user_id } of clubMembers) {
      if (!clubMemberMap[club_id]) clubMemberMap[club_id] = new Set();
      clubMemberMap[club_id].add(user_id);
    }

    const redisOps: Array<{ key: string; value: any }> = [];

    // 3. Score clubs for each user
    for (const userId of userIds) {
      const user = userMap[userId];
      if (!user) continue;
      const userLat = user.latitude;
      const userLon = user.longitude;
      if (userLat == null || userLon == null) continue;

      const userInterestsSet = userInterestMap[userId] || new Set();
      const userFriendsSet = userFriendMap[userId] || new Set();

      const nearbyClubs = allClubs.filter((club) => {
        if (club.latitude == null || club.longitude == null) return false;
        return this.haversine(userLat, userLon, club.latitude, club.longitude) < 500;
      });

      const scoredClubs = nearbyClubs.map((club) => {
        const distance = this.haversine(userLat, userLon, club.latitude, club.longitude);
        const locationScore = Math.max(0, 20 - (distance / 500) * 20);

        const daysSinceCreated = Math.abs(dayjs().diff(dayjs(club.created_at), 'day'));
        const timingScore = 20 / (daysSinceCreated + 1);

        const memberCount = Number(club.member_count) || 0;
        const popularityScore = Math.min(memberCount * 0.5, 10);

        const clubInterestsSet = clubInterestMap[club.id] || new Set();
        const jaccardScore = this.jaccard(userInterestsSet, clubInterestsSet) * 10;

        const clubMembersSet = clubMemberMap[club.id] || new Set();
        const friendMemberScore = Math.min(
          [...clubMembersSet].filter((uid) => userFriendsSet.has(uid)).length * 3,
          15,
        );

        const score = locationScore + timingScore + popularityScore + jaccardScore + friendMemberScore;
        return { clubId: club.id, score };
      });

      const top = scoredClubs.sort((a, b) => b.score - a.score).slice(0, 500);

      const redisKey = `personalized:club:feed:${userId}`;
      const feedObj = {
        club_ids: top.map((c) => c.clubId),
        version: uuidv4(),
        created_at: Date.now(),
        total_clubs: top.length,
      };
      redisOps.push({ key: redisKey, value: feedObj });
    }

    const pipeline = this.redisClient.multi();
    for (const op of redisOps) {
      pipeline.set(op.key, JSON.stringify(op.value), { EX: 60 * 60 * 24 * 3 }); // 3 days TTL
    }
    await pipeline.exec();
  }

  private async getBoostedPostsFromRedis() {
    let boostedIds = new Set<string>();
    try {
      const keys: string[] = [];
      // node-redis v4 scanIterator is available on the client
      for await (const key of (this.redisClient as any).scanIterator({
        MATCH: 'post:boosted:*',
        COUNT: 1000,
      })) {
        keys.push(String(key));
      }
      boostedIds = new Set(
        keys.map((k) => k.substring('post:boosted:'.length))
      );
    } catch (e) {
      this.logger.error('Failed to scan boosted post keys from Redis', e);
    }
    return boostedIds;
  }
}
