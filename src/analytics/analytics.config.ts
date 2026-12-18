/**
 * KPI tracking settings, all from the environment. Nothing is sent unless ANALYTICS_ENABLED is true
 * and the Mixpanel project is configured; outside PROD the production project is refused (see
 * MixpanelPublisher), so a test environment can only write to a test project.
 */
export interface AnalyticsConfig {
  enabled: boolean;
  /** EU residency host; the project lives in the EU. */
  apiHost: string;
  projectId: string | undefined;
  /** Needed for profile updates. */
  projectToken: string | undefined;
  /** Owner or Admin service account; /import needs one. */
  serviceAccountUsername: string | undefined;
  serviceAccountSecret: string | undefined;
  /** The production project, which only ENVIRONMENT_NAME=PROD may write to. */
  productionProjectId: string;
  isProduction: boolean;
  /** Attendances are judged this long after the event ended. */
  attendWaitHours: number;
  /** Event Summary is sent this long after the event ended. */
  summaryWaitHours: number;
  /** Proof (a check-in, a rating, a like) arriving later than this after the end is ignored. */
  proofWindowDays: number;
  /** Better Stack heartbeat URLs: pinged after each successful run, and with /fail after a failed one. */
  syncHeartbeatUrl: string | undefined;
  dailyHeartbeatUrl: string | undefined;
}

export function readAnalyticsConfig(
  env: NodeJS.ProcessEnv = process.env,
): AnalyticsConfig {
  return {
    enabled: env.ANALYTICS_ENABLED === 'true',
    apiHost: env.MIXPANEL_API_HOST ?? 'https://api-eu.mixpanel.com',
    projectId: env.MIXPANEL_ANALYTICS_PROJECT_ID,
    projectToken: env.MIXPANEL_ANALYTICS_PROJECT_TOKEN,
    serviceAccountUsername: env.MIXPANEL_SERVICE_ACCOUNT_USERNAME,
    serviceAccountSecret: env.MIXPANEL_SERVICE_ACCOUNT_SECRET,
    productionProjectId: env.MIXPANEL_PROJECT_ID ?? '3497684',
    isProduction: env.ENVIRONMENT_NAME === 'PROD',
    attendWaitHours: +(env.ANALYTICS_ATTEND_WAIT_HOURS ?? 24),
    summaryWaitHours: +(env.ANALYTICS_SUMMARY_WAIT_HOURS ?? 72),
    proofWindowDays: +(env.ANALYTICS_PROOF_WINDOW_DAYS ?? 30),
    syncHeartbeatUrl: env.ANALYTICS_SYNC_HEARTBEAT_URL,
    dailyHeartbeatUrl: env.ANALYTICS_DAILY_HEARTBEAT_URL,
  };
}

export const ANALYTICS_CONFIG = 'ANALYTICS_CONFIG';
