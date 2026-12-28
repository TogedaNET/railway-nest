import { Pool } from 'pg';

/** Mixpanel reads datetime properties as UTC in this form. */
export function mixpanelDate(
  value: Date | null | undefined,
): string | undefined {
  return value ? value.toISOString().slice(0, 19) : undefined;
}

/** pg returns numeric and bigint as strings. */
export function num(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value);
}

export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

export type EventBlock = Record<string, unknown> & {
  hostId: string;
  eventStart: string;
};
export type PersonBlock = {
  homeCity?: string;
  homeCountry?: string;
  userRole?: string;
};

/**
 * The event block of each post, as sent with every event-related Mixpanel event: read live while the
 * post exists (analytics_post_snapshot), otherwise from the snapshot analytics_event kept when it
 * ended. peopleCount is the count at sending time.
 */
export async function eventBlocks(
  pool: Pool,
  postIds: string[],
): Promise<Map<string, EventBlock>> {
  if (postIds.length === 0) return new Map();
  const { rows } = await pool.query(
    `WITH ids AS (SELECT DISTINCT unnest($1::varchar[]) AS post_id)
     SELECT s.*, analytics_people_count(s.post_id) AS people_count
     FROM ids CROSS JOIN LATERAL analytics_post_snapshot(ids.post_id) s
     UNION ALL
     SELECT e.post_id, e.host_id, e.host_role, e.club_id, e.event_start, e.event_end, e.city, e.country,
            e.is_paid, e.price_eur, e.currency, coalesce(e.people_count, e.real_people_count)
     FROM ids JOIN analytics_event e ON e.post_id = ids.post_id
     WHERE NOT EXISTS (SELECT 1 FROM post p WHERE p.id = e.post_id)`,
    [postIds],
  );
  return new Map(
    rows.map((r) => [
      r.post_id,
      {
        postId: r.post_id,
        eventCity: r.city ?? undefined,
        eventCountry: r.country ?? undefined,
        clubId: r.club_id ?? undefined,
        isClubEvent: r.club_id != null,
        isPaid: !!r.is_paid,
        price: num(r.price_eur),
        hostId: r.host_id,
        hostRole: r.host_role ?? undefined,
        eventStart: mixpanelDate(r.event_start),
        eventEnd: mixpanelDate(r.event_end),
        peopleCount: num(r.people_count),
      },
    ]),
  );
}

/**
 * The person block of each user: home city and country from their profile location, and their
 * role. Deleted users are left out, so callers send them nothing.
 */
export async function personBlocks(
  pool: Pool,
  userIds: string[],
): Promise<Map<string, PersonBlock>> {
  if (userIds.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT u.id, u.user_role, rc.city, rc.country
     FROM user_info u
     LEFT JOIN LATERAL resolve_city(u.latitude, u.longitude) rc ON true
     WHERE u.id = ANY($1::varchar[]) AND NOT coalesce(u.is_deleted, false)`,
    [[...new Set(userIds)]],
  );
  return new Map(
    rows.map((r) => [
      r.id,
      {
        homeCity: r.city ?? undefined,
        homeCountry: r.country ?? undefined,
        userRole: r.user_role ?? undefined,
      },
    ]),
  );
}
