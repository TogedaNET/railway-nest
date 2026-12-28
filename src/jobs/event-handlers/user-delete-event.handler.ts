import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { RedisClientType } from 'redis';
import { BaseRedisEventHandler } from './base-event-handler';
import { deleteMemoriesOfUser, deleteMemoryNotificationsOfPost } from './memories-cleanup';
import { SesService } from '../../ses/ses.service';

/** The email a cleaned-up user is anonymized to (step 5); also how a finished cleanup is recognized. */
export const DELETED_EMAIL = 'deletedEmail';

/**
 * Handles user.delete Redis pub/sub events
 * Cleans up user data across the system when a user account is deleted
 * 
 * Event payload: { userId: string, timestamp: number }
 */
export class UserDeleteEventHandler extends BaseRedisEventHandler {
    constructor(
        private readonly pgPool: Pool,
        private readonly redisClient: RedisClientType<any, any>,
        private readonly sesService: SesService,
    ) {
        super('UserDeleteEventHandler');
    }

    async handle(message: string): Promise<void> {
        this.logger.log(`Received user.delete event: ${message}`);

        const parsed = this.parseMessage(message, 'user.delete');
        if (!parsed) return;

        const userId = parsed?.userId;
        const timestamp = parsed?.timestamp;

        if (!userId) {
            this.logger.error('user.delete event missing userId');
            return;
        }

        const client = await this.pgPool.connect();
        try {
            await client.query('BEGIN');

            // 0. Get user email before anonymization. FOR UPDATE serializes this with any other
            // run for the same user (the live event and the sweep can overlap).
            const { rows: userEmailRows } = await client.query(
                'SELECT email, is_deleted FROM user_info WHERE id = $1 FOR UPDATE',
                [userId],
            );

            // Guard: if there is no user_info row (already deleted, replayed event,
            // or a user that never completed signup) there is nothing to clean up.
            // Proceeding would fail the fk_user_profilephotos_on_user constraint on the
            // placeholder INSERT below and crash the process.
            if (!userEmailRows.length) {
                this.logger.warn(
                    `user.delete event for user ${userId} skipped: no user_info row found (already deleted or never existed)`,
                );
                await client.query('ROLLBACK');
                return;
            }

            // Already cleaned up: the anonymized email is what step 5 leaves behind. The API sets
            // is_deleted before publishing, so is_deleted alone does not mean the cleanup ran.
            if (userEmailRows[0].is_deleted && userEmailRows[0].email === DELETED_EMAIL) {
                this.logger.warn(`user.delete event for user ${userId} skipped: already cleaned up`);
                await client.query('ROLLBACK');
                return;
            }

            const userEmail = userEmailRows[0].email;
            // KPI tracking needs the api release that adds its tables and functions. Until that is
            // live, the clean-up skips the analytics steps instead of failing on them.
            const analytics = await this.analyticsReady(client);
            // 1. Delete all user posts
            const { rows: userPosts } = await client.query(
                'SELECT id FROM post WHERE user_id = $1',
                [userId],
            );

            for (const post of userPosts) {
                await this.deletePost(client, post.id, analytics);
                this.logger.log(`Deleted post ${post.id} for user ${userId}`);
            }

            // 2. Delete user-owned chat rooms (direct messages, etc.)
            const { rows: userChatRooms } = await client.query(
                'SELECT id FROM chat_room WHERE user_id = $1',
                [userId],
            );
            for (const chatRoom of userChatRooms) {
                await this.deleteChatRoom(client, chatRoom.id);
                this.logger.log(`Deleted chat room ${chatRoom.id} owned by user ${userId}`);
            }

            // Delete stripe charges for the user
            // await this.pgPool.query('DELETE FROM stripe_charge WHERE user_id = $1', [userId]);

            this.logger.log(`Deleted all posts and related data for user ${userId}`);

            // 3. Handle club memberships
            const { rows: userClubs } = await client.query(
                `SELECT c.id as club_id, COUNT(cm.id) as member_count, c.user_id as owner_id
         FROM club c
         JOIN club_member cm ON c.id = cm.club_id
         WHERE c.id IN (
           SELECT club_id FROM club_member WHERE user_id = $1
         )
         GROUP BY c.id, c.user_id`,
                [userId],
            );

            for (const club of userClubs) {
                const memberCount = Number(club.member_count);

                if (memberCount === 1) {
                    // User is the only member - delete the club

                    // First, delete all posts belonging to this club
                    const { rows: clubPosts } = await client.query(
                        'SELECT id FROM post WHERE club_id = $1',
                        [club.club_id],
                    );
                    for (const clubPost of clubPosts) {
                        await this.deletePost(client, clubPost.id, analytics);
                        this.logger.log(`Deleted club post ${clubPost.id} from club ${club.club_id}`);
                    }

                    // Delete club-related data. Subscriptions reference both members and tiers,
                    // and members reference tiers (pending_tier_id), so: subscriptions, members, tiers.
                    await this.deleteSubscriptions(
                        client,
                        `club_member_id IN (SELECT id FROM club_member WHERE club_id = $1)
                         OR club_tier_id IN (SELECT id FROM club_tier WHERE club_id = $1)`,
                        [club.club_id],
                    );
                    await client.query('DELETE FROM club_member WHERE club_id = $1', [
                        club.club_id,
                    ]);
                    await client.query(
                        'DELETE FROM club_tier_benefit WHERE club_tier_id IN (SELECT id FROM club_tier WHERE club_id = $1)',
                        [club.club_id],
                    );
                    await client.query(
                        'DELETE FROM post_tier_restriction WHERE club_tier_id IN (SELECT id FROM club_tier WHERE club_id = $1)',
                        [club.club_id],
                    );
                    await client.query('DELETE FROM club_tier WHERE club_id = $1', [club.club_id]);
                    await client.query('DELETE FROM club_interests WHERE club_id = $1', [
                        club.club_id,
                    ]);
                    await client.query('DELETE FROM club_images WHERE club_id = $1', [
                        club.club_id,
                    ]);
                    await client.query('DELETE FROM club_join_requests WHERE club_id = $1', [
                        club.club_id,
                    ]);
                    await client.query('DELETE FROM club_memories WHERE club_id = $1', [
                        club.club_id,
                    ]);

                    // Delete chat rooms belonging to the club
                    const { rows: clubChatRooms } = await client.query(
                        'SELECT id FROM chat_room WHERE club_id = $1',
                        [club.club_id],
                    );
                    for (const chatRoom of clubChatRooms) {
                        await this.deleteChatRoom(client, chatRoom.id);
                    }

                    // Delete activities related to the club
                    await client.query('DELETE FROM activity WHERE club_id = $1', [club.club_id]);

                    // Delete reports about the club
                    await client.query('DELETE FROM report WHERE reported_club_id = $1', [club.club_id]);

                    // TODO archive reports about the club?

                    // Finally, delete the club itself
                    await client.query('DELETE FROM club WHERE id = $1', [club.club_id]);
                    this.logger.log(`Deleted club ${club.club_id} (user was only member)`);
                } else if (memberCount > 1) {
                    // Multiple members - remove user and potentially promote new owner
                    await this.deleteSubscriptions(
                        client,
                        'club_member_id IN (SELECT id FROM club_member WHERE user_id = $1 AND club_id = $2)',
                        [userId, club.club_id],
                    );
                    await client.query(
                        'DELETE FROM club_member WHERE user_id = $1 AND club_id = $2',
                        [userId, club.club_id],
                    );

                    // If user was the owner, promote a new owner
                    if (club.owner_id === userId) {
                        // Try to find an admin to promote
                        const { rows: admins } = await client.query(
                            `SELECT cm.user_id FROM club_member cm 
               WHERE cm.club_id = $1 AND cm.type = 0 LIMIT 1`,
                            [club.club_id],
                        );

                        let newOwnerId: string;
                        if (admins.length > 0) {
                            newOwnerId = admins[0].user_id;
                        } else {
                            // No admin found, promote any member
                            const { rows: anyMember } = await client.query(
                                'SELECT user_id FROM club_member WHERE club_id = $1 LIMIT 1',
                                [club.club_id],
                            );
                            if (anyMember.length > 0) {
                                newOwnerId = anyMember[0].user_id;
                                // Promote them to admin
                                await client.query(
                                    `UPDATE club_member SET type = 0
                   WHERE user_id = $1 AND club_id = $2`,
                                    [newOwnerId, club.club_id],
                                );
                            }
                        }

                        // Update club owner
                        if (newOwnerId) {
                            await client.query('UPDATE club SET user_id = $1 WHERE id = $2', [
                                newOwnerId,
                                club.club_id,
                            ]);
                            this.logger.log(
                                `Promoted user ${newOwnerId} as new owner of club ${club.club_id}`,
                            );
                        }
                    }

                    this.logger.log(`Removed user ${userId} from club ${club.club_id}`);
                }
            }

            // 4. Clear Redis caches (Not needed in my opinion)
            // await this.redisClient.del(`personalized:feed:${userId}`);
            // this.logger.log(`Cleared Redis cache for user ${userId}`);

            // 5. Anonymize user data (instead of full deletion for data integrity)
            await client.query(
                `UPDATE user_info SET 
          stripe_account_id = NULL,
          first_name = 'Deleted',
          last_name = 'user',
          email = 'deletedEmail',
          phone_number = 'deletedPhoneNumber',
          verified_email = false,
          verified_phone = false,
          status = 'OFFLINE',
          is_deleted = true
         WHERE id = $1`,
                [userId],
            );
            this.logger.log(`Anonymized user data for user ${userId}`);

            // 5b. KPI tracking keeps what the user attended, hosted and paid for, under one random ID
            // so counts stay right and the person can no longer be identified. The readable keys of
            // events already sent to Mixpanel name them too. Their Mixpanel profile is deleted by the
            // analytics daily job, which finds them by is_deleted.
            if (analytics) {
                await this.anonymizeAnalytics(client, userId);
            }

            // 6. Clear relationships
            await client.query(
                'DELETE FROM friend_request WHERE from_user_id = $1 OR to_user_id = $1',
                [userId],
            );
            await client.query(
                'DELETE FROM user_friends WHERE user_id = $1 OR friend_id = $1',
                [userId],
            );
            await client.query(
                'DELETE FROM block_users WHERE block_user_id = $1 OR target_user_id = $1',
                [userId],
            );
            this.logger.log(`Cleared relationships for user ${userId}`);

            // 7. Clear collections
            await client.query('DELETE FROM user_saved_posts WHERE user_id = $1', [
                userId,
            ]);
            await client.query('DELETE FROM user_hidden_posts WHERE user_id = $1', [
                userId,
            ]);
            await client.query(
                'DELETE FROM participation_rating WHERE to_user_id = $1',
                [userId],
            );
            await client.query('DELETE FROM unique_device WHERE user_id = $1', [
                userId,
            ]);
            await deleteMemoriesOfUser(client, userId);
            await client.query('DELETE FROM report WHERE reported_user_id = $1', [
                userId,
            ]);
            await client.query('DELETE FROM badge_task WHERE user_id = $1', [userId]);
            await client.query('DELETE FROM user_badges WHERE user_id = $1', [userId]);
            if (await this.hasProAgreements(client)) {
                await client.query('DELETE FROM pro_agreement WHERE user_id = $1', [userId]);
            }
            // Their one birthday change and one gender change.
            await client.query('DELETE FROM user_birthday_edit WHERE user_id = $1', [userId]);
            if (await this.hasGenderEdits(client)) {
                await client.query('DELETE FROM user_gender_edit WHERE user_id = $1', [userId]);
            }
            await client.query('DELETE FROM user_interests WHERE user_id = $1', [
                userId,
            ]);
            await client.query('DELETE FROM user_profile_photos WHERE user_id = $1', [
                userId,
            ]);
            await client.query('DELETE FROM club_join_requests WHERE join_requests = $1', [userId]);
            await client.query('DELETE FROM post_join_requests WHERE join_requests = $1', [userId]);
            await client.query('DELETE FROM wait_request WHERE user_id = $1', [userId]);
            // Co-host invites sent to them; the ones to their own events went with the events.
            if (await this.hasCoHostInvites(client)) {
                await client.query('DELETE FROM co_host_invite WHERE user_id = $1', [userId]);
            }
            await client.query('INSERT INTO user_profile_photos (user_id, profile_photos) VALUES ($1, $2)', [
                userId,
                'https://togeda-profile-photos.s3.eu-central-1.amazonaws.com/istockphoto-1495088043-612x612.jpg', // or some placeholder value
            ]);
            this.logger.log(`Cleared collections for user ${userId}`);

            // 8. Delete activities
            await client.query('DELETE FROM activity WHERE user_id = $1', [userId]);
            this.logger.log(`Deleted activities for user ${userId}`);

            await client.query('COMMIT');
            this.logger.log(
                `User deletion cleanup completed successfully for user ${userId} at timestamp ${timestamp}`,
            );

            // 9. Send email for feedback
            try {
                await this.sesService.sendHtmlEmail(
                    userEmail,
                    'Feedback Request From Togeda',
                    `
          <h2>We're Sorry to See You Go</h2>
          <p>Your account has been successfully deleted from Togeda.</p>
          <p>We'd love to hear your feedback to help us improve. Could you take a moment to let us know why you decided to leave?</p>
          <p>Your insights are valuable to us and will help make Togeda better for everyone.</p>
          <p>Thank you for being part of our community.</p>
        `,
                );
                this.logger.log(`Feedback request sent to ${userEmail} for user ${userId}`);
            } catch (emailError) {
                this.logger.error(`Failed to send deletion notification email for user ${userId}:`, emailError);
                // Don't throw - email failure shouldn't fail the entire deletion process
            }

        } catch (error) {
            await client.query('ROLLBACK');
            this.logger.error(`Error handling user.delete event for user ${userId}:`, error);
            throw error;
        } finally {
            client.release();
        }
    }

    /** False until the API's co-host migration has run, so this service can be deployed before it. */
    private async hasCoHostInvites(client: PoolClient): Promise<boolean> {
        const { rows } = await client.query(`SELECT to_regclass('co_host_invite') IS NOT NULL AS exists`);
        return rows[0].exists;
    }

    /** False until the API's Pro migration has run, so this service can be deployed before it. */
    private async hasProAgreements(client: PoolClient): Promise<boolean> {
        const { rows } = await client.query(`SELECT to_regclass('pro_agreement') IS NOT NULL AS exists`);
        return rows[0].exists;
    }

    /** False until the API's gender migration has run, so this service can be deployed before it. */
    private async hasGenderEdits(client: PoolClient): Promise<boolean> {
        const { rows } = await client.query(`SELECT to_regclass('user_gender_edit') IS NOT NULL AS exists`);
        return rows[0].exists;
    }

    /**
     * Delete a post and all its associated data
     * Follows the same logic as the Java PostService.delete() method
     */
    private async deletePost(client: PoolClient, postId: string, analytics: boolean): Promise<void> {
        // Before anything is deleted: KPI tracking judges who attended an ended event from these
        // rows. The function never fails the transaction; false means it rolled its own work back.
        if (analytics) {
            const { rows: finalized } = await client.query(
                'SELECT finalize_analytics_event($1) AS ok',
                [postId],
            );
            if (!finalized[0]?.ok) {
                this.logger.error(`Could not finalize analytics for post ${postId} before deleting it`);
            }
        }
        await deleteMemoryNotificationsOfPost(client, postId);

        // Delete post participants
        await client.query('DELETE FROM post_participant WHERE post_id = $1', [postId]);

        // Delete participation ratings
        await client.query('DELETE FROM participation_rating WHERE post_id = $1', [postId]);

        // Delete user saves (many-to-many) - removeAllUserSaves()
        await client.query('DELETE FROM user_saved_posts WHERE post_id = $1', [postId]);

        // Delete user hidden posts (many-to-many) - removeAllTimesItWasHidden()
        await client.query('DELETE FROM user_hidden_posts WHERE post_id = $1', [postId]);

        // Delete notifications related to the post (using JSONB operator)
        await client.query(
            `DELETE FROM notification WHERE alert_body::jsonb @> $1::jsonb`,
            [JSON.stringify({ postId })]
        );

        // The co-host rows name the event under post.id. Only the people invited and the host have
        // them, so this goes through the for_user_id index. The invites themselves cascade with the post.
        if (await this.hasCoHostInvites(client)) {
            await client.query(
                `DELETE FROM notification
                 WHERE for_user_id IN (SELECT user_id FROM co_host_invite WHERE post_id = $1
                                       UNION SELECT user_id FROM post WHERE id = $1)
                   AND alert_body ->> 'alertBodyTypeAsString' IN ('coHostInvite', 'coHostInviteAccepted')
                   AND alert_body -> 'post' ->> 'id' = $1`,
                [postId],
            );
        }

        // Archive reports before deleting
        const { rows: reports } = await client.query(
            'SELECT id, description, reporter_id, reported_user_id, reported_post_id, reported_club_id, report_type, created_at FROM report WHERE reported_post_id = $1',
            [postId],
        );

        for (const report of reports) {
            const reportData = JSON.stringify(report);
            await client.query(
                'INSERT INTO archived_report (id, report_data) VALUES ($1, $2)',
                [report.id, reportData],
            );
        }

        // Delete reports
        await client.query('DELETE FROM report WHERE reported_post_id = $1', [postId]);

        // Delete post interests
        await client.query('DELETE FROM post_interests WHERE post_id = $1', [postId]);

        // Delete post images
        await client.query('DELETE FROM post_images WHERE post_id = $1', [postId]);

        // Delete post join requests
        await client.query('DELETE FROM post_join_requests WHERE post_id = $1', [postId]);

        // Delete ratings for the post
        await client.query('DELETE FROM rating WHERE post_id = $1', [postId]);

        // Delete wait requests for the post
        await client.query('DELETE FROM wait_request WHERE post_id = $1', [postId]);

        // Delete activities for the post
        await client.query('DELETE FROM activity WHERE post_id = $1', [postId]);

        // Delete stripe charges for the post
        // await client.query('DELETE FROM stripe_charge WHERE post_id = $1', [postId]);

        // Delete chat room associated with post
        const { rows: chatRooms } = await client.query(
            'SELECT id FROM chat_room WHERE post_id = $1',
            [postId],
        );
        for (const chatRoom of chatRooms) {
            await this.deleteChatRoom(client, chatRoom.id);
        }

        // Delete tier restrictions, entry passes and ticket types (the API cascades ticket types and
        // promo codes when it deletes a post). Ticket purchases are payment records and are kept, so a
        // post with purchases still fails here, as it does when the API deletes it.
        await client.query('DELETE FROM post_tier_restriction WHERE post_id = $1', [postId]);
        await client.query('DELETE FROM ticket WHERE post_id = $1', [postId]);
        await client.query(
            `DELETE FROM event_promo_code_ticket
             WHERE promo_code_id IN (SELECT id FROM event_promo_code WHERE post_id = $1)
                OR event_ticket_id IN (SELECT id FROM event_ticket WHERE post_id = $1)`,
            [postId],
        );
        await client.query(
            'DELETE FROM event_ticket_reservation WHERE event_ticket_id IN (SELECT id FROM event_ticket WHERE post_id = $1)',
            [postId],
        );
        await client.query('DELETE FROM event_promo_code WHERE post_id = $1', [postId]);
        await client.query('DELETE FROM event_ticket WHERE post_id = $1', [postId]);

        // Delete the post itself
        await client.query('DELETE FROM post WHERE id = $1', [postId]);
    }

    /**
     * Whether the api's KPI tracking migration is in this database. Its functions are created last,
     * after the tables, so the finalize function existing means everything does.
     */
    private async analyticsReady(client: PoolClient): Promise<boolean> {
        const { rows } = await client.query(
            `SELECT to_regprocedure('finalize_analytics_event(varchar, interval)') IS NOT NULL AS ready`,
        );
        if (!rows[0].ready) {
            this.logger.warn('KPI tracking tables are not in this database yet; skipping the analytics steps');
        }
        return rows[0].ready;
    }

    /** Replaces the user's ID in the KPI tracking tables with one random ID. */
    private async anonymizeAnalytics(client: PoolClient, userId: string): Promise<void> {
        const anonymousId = randomUUID();
        await client.query('UPDATE analytics_event SET host_id = $2 WHERE host_id = $1', [userId, anonymousId]);
        await client.query('UPDATE analytics_attendance SET user_id = $2 WHERE user_id = $1', [userId, anonymousId]);
        await client.query(
            'UPDATE club_subscription_cancellation SET user_id = $2 WHERE user_id = $1',
            [userId, anonymousId],
        );
        await client.query(
            `UPDATE analytics_sent SET insert_key = replace(insert_key, $1, $2)
             WHERE strpos(insert_key, $1) > 0`,
            [userId, anonymousId],
        );
        this.logger.log(`Anonymized analytics for user ${userId}`);
    }

    /**
     * Delete club tier subscriptions matching `where`. The API cancels paid Stripe subscriptions
     * before publishing user.delete; one that is still attached here would keep charging after its
     * row is gone, so it is logged for a manual cancel.
     */
    private async deleteSubscriptions(client: PoolClient, where: string, params: unknown[]): Promise<void> {
        const { rows } = await client.query(
            `DELETE FROM club_member_subscription WHERE ${where}
             RETURNING id, stripe_subscription_id, status`,
            params,
        );
        for (const sub of rows) {
            if (sub.stripe_subscription_id && sub.status !== 'CANCELED') {
                this.logger.error(
                    `Deleted club subscription ${sub.id} still linked to Stripe subscription ${sub.stripe_subscription_id} (status ${sub.status}); cancel it in Stripe`,
                );
            }
        }
    }

    /**
     * Delete a chat room and all its associated data
     * Reusable method for chat room deletion across different contexts
     */
    private async deleteChatRoom(client: PoolClient, chatRoomId: string): Promise<void> {
        // Clear latest_message reference first (foreign key constraint)
        await client.query('UPDATE chat_room SET latest_message = NULL WHERE id = $1', [chatRoomId]);

        // Delete chat message likes
        await client.query(
            'DELETE FROM chat_message_liked_by_users WHERE chat_message_id IN (SELECT id FROM chat_message WHERE chat_id = $1)',
            [chatRoomId],
        );

        // Delete chat message read receipts
        await client.query(
            'DELETE FROM chat_message_read_by_users WHERE chat_message_id IN (SELECT id FROM chat_message WHERE chat_id = $1)',
            [chatRoomId],
        );

        // Delete chat messages
        await client.query('DELETE FROM chat_message WHERE chat_id = $1', [chatRoomId]);

        // Delete active users
        await client.query('DELETE FROM chat_room_active_users WHERE chat_room_id = $1', [chatRoomId]);

        // Delete muted users
        await client.query('DELETE FROM chat_room_muted_users WHERE chat_room_id = $1', [chatRoomId]);

        // Delete participants
        await client.query('DELETE FROM chat_room_participants WHERE chat_room_id = $1', [chatRoomId]);

        // Delete the chat room itself
        await client.query('DELETE FROM chat_room WHERE id = $1', [chatRoomId]);
    }
}
