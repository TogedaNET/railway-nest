import { PoolClient } from 'pg';

/** The kinds of notification Memories writes. They name the event under post.id. */
const KINDS = `('memoriesAdded', 'memoriesAsk', 'memoryRemovalRequest')`;

/** False until the API's Memories migration has run, so this service can be deployed before it. */
async function hasMemories(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query(`SELECT to_regclass('memory') IS NOT NULL AS exists`);
    return rows[0].exists;
}

/**
 * The event's Memories notifications. Call it before the event's participants are deleted: only they
 * have these rows, and going through them uses the for_user_id index. The photos cascade with the
 * event, and the API's hourly clean-up deletes their files.
 */
export async function deleteMemoryNotificationsOfPost(client: PoolClient, postId: string): Promise<void> {
    if (!(await hasMemories(client))) return;
    await client.query(
        `DELETE FROM notification
         WHERE for_user_id IN (SELECT user_id FROM post_participant WHERE post_id = $1
                               UNION SELECT user_id FROM post WHERE id = $1)
           AND alert_body ->> 'alertBodyTypeAsString' IN ${KINDS}
           AND alert_body -> 'post' ->> 'id' = $1`,
        [postId],
    );
}

/**
 * Everything of theirs in other people's events: photos, photos on their profile, removal requests and
 * the traces of these in other people's notifications. Call it before their reports are deleted.
 */
export async function deleteMemoriesOfUser(client: PoolClient, userId: string): Promise<void> {
    if (!(await hasMemories(client))) return;

    // The API's 5-minute job rewrites the "added photos" rows of these events without them, or deletes
    // them. Only for events that ended with the switch on (in_flow): the others have no such rows and must
    // not get any. This is also the lock the API takes to change an event's photos, so in a fixed order.
    await client.query(
        `UPDATE memory_event SET dirty = true
         WHERE post_id IN (SELECT post_id FROM memory_event
                           WHERE in_flow AND post_id IN (SELECT post_id FROM memory WHERE added_by = $1)
                           ORDER BY post_id FOR UPDATE)`,
        [userId],
    );

    // The hosts' rows: anyone's requests about their photos, and their own requests about others'.
    await client.query(
        `DELETE FROM notification n
         USING (SELECT m.id AS memory_id, m.added_by, p.user_id
                FROM memory_removal_request r
                JOIN memory m ON m.id = r.memory_id
                JOIN LATERAL (SELECT user_id FROM post_participant WHERE post_id = m.post_id
                              UNION SELECT user_id FROM post WHERE id = m.post_id) p ON true
                WHERE m.added_by = $1 OR r.user_id = $1) h
         WHERE n.for_user_id = h.user_id
           AND n.alert_body ->> 'alertBodyTypeAsString' = 'memoryRemovalRequest'
           AND n.alert_body ->> 'memoryId' = h.memory_id
           AND (h.added_by = $1 OR n.alert_body -> 'fromUser' ->> 'id' = $1)`,
        [userId],
    );

    // A reported photo is kept for 30 more days, so what was said about it is kept too.
    const { rows: reports } = await client.query(
        `SELECT id, description, reporter_id, reported_user_id, reported_memory_id, reported_memory_post_id,
                reported_memory_url, report_type, created_at
         FROM report WHERE reported_user_id = $1 AND reported_memory_id IS NOT NULL`,
        [userId],
    );
    for (const report of reports) {
        await client.query('INSERT INTO archived_report (id, report_data) VALUES ($1, $2)', [
            report.id,
            JSON.stringify(report),
        ]);
    }

    // On others' profiles and with requests about them, these cascade. memory_file stays: it leads the
    // API's clean-up to the files.
    await client.query('DELETE FROM memory WHERE added_by = $1', [userId]);
    await client.query('DELETE FROM memory_on_profile WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM memory_removal_request WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM memory_removal_push WHERE user_id = $1', [userId]);
}
