-- Fixtures for analytics.integration.spec.ts. Times are relative to now(); every place is in Sofia.
-- A throwaway database: CASCADE empties everything that references these tables.
TRUNCATE analytics_event, analytics_attendance, analytics_sent, club_subscription_cancellation,
         stripe_charge, user_info, post, club, currency CASCADE;

INSERT INTO currency (id, name, symbol, code) VALUES (1, 'Euro', '€', 'EUR'), (2, 'Lev', 'лв', 'BGN');

INSERT INTO user_info (id, email, sub_to_email, first_name, last_name, gender, birth_date, visible_gender,
                       occupation, verified_phone, verified_email, name, latitude, longitude, status, is_deleted, user_role)
SELECT 'u' || g, 'u' || g || '@t', false, 'U', g::text, 0, '1990-01-01', true, 'x', false, false, 'Sofia',
       42.663, 23.388, 'OFFLINE', false, CASE WHEN g = 0 THEN 'PARTNER' ELSE 'NORMAL' END
FROM generate_series(0, 40) g;
-- An account whose clean-up already ran.
INSERT INTO user_info (id, email, sub_to_email, first_name, last_name, gender, birth_date, visible_gender,
                       occupation, verified_phone, verified_email, name, latitude, longitude, status, is_deleted, user_role)
VALUES ('ud', 'deletedEmail', false, 'Deleted', 'user', 0, '1990-01-01', true, 'x', false, false, 'Sofia',
        42.663, 23.388, 'OFFLINE', true, 'NORMAL');

INSERT INTO club (id, title, accessibility, ask_to_join, permissions, name, latitude, longitude, created_at, user_id)
VALUES ('club-1', 'Runners', 'PUBLIC', false, 'ALL', 'Sofia', 42.6977, 23.3219, now() - interval '200 days', 'u0');
INSERT INTO club_tier (id, club_id, name, monthly_price, currency_id) VALUES ('tier-1', 'club-1', 'Gold', 5, 1);
INSERT INTO club_member (id, club_id, user_id, type) VALUES ('cm1', 'club-1', 'u1', 1), ('cm5', 'club-1', 'u5', 1);
INSERT INTO club_member_subscription (id, club_member_id, club_tier_id, status, created_at, cancel_at_period_end,
                                      stripe_subscription_id)
VALUES ('sub-5', 'cm5', 'tier-1', 'ACTIVE', now() - interval '40 days', false, 'stripe_sub_5');

-- (id, host, status, from, to, payment, currency, club)
CREATE TEMP TABLE fx (id text, host text, status text, from_date timestamp, to_date timestamp, payment float8,
                      currency_id bigint, club_id text);
INSERT INTO fx VALUES
 -- real by a guest's arrival; in the club; 10 BGN
 ('A_arrival',   'u0', 'HAS_ENDED',   now() - interval '2 days 3 hours', now() - interval '2 days', 10, 2, 'club-1'),
 -- real by a guest's rating
 ('B_rating',    'u0', 'HAS_ENDED',   now() - interval '4 days 2 hours', now() - interval '4 days', 0, null, null),
 -- only the host rated: not real
 ('C_hostonly',  'u0', 'HAS_ENDED',   now() - interval '4 days 2 hours', now() - interval '4 days', 0, null, null),
 -- two people: not real
 ('D_twopeople', 'u0', 'HAS_ENDED',   now() - interval '4 days 2 hours', now() - interval '4 days', 0, null, null),
 -- not over yet
 ('E_started',   'u0', 'HAS_STARTED', now() - interval '1 hour',          now() + interval '1 hour', 0, null, null),
 -- 13 people: 2 likes needed
 ('F_big',       'u0', 'HAS_ENDED',   now() - interval '5 days 2 hours', now() - interval '5 days', 0, null, null),
 -- free post price, paid ticket type
 ('H_ticketed',  'u0', 'HAS_ENDED',   now() - interval '6 days 2 hours', now() - interval '6 days', 0, 1, null),
 -- outside the 30-day window: only the history import judges it
 ('J_old',       'u0', 'HAS_ENDED',   now() - interval '41 days',         now() - interval '40 days', 0, null, null),
 -- ended an hour ago: real at once, attendances after the 24-hour wait
 ('K_recent',    'u0', 'HAS_ENDED',   now() - interval '3 hours',         now() - interval '1 hour', 25, 1, null),
 -- 120 days ago: its guests have lapsed since
 ('O_lapsed',    'u0', 'HAS_ENDED',   now() - interval '121 days',        now() - interval '120 days', 0, null, null),
 -- hosted by u40, who deletes their account in the test
 ('P_deleted',   'u40', 'HAS_ENDED',  now() - interval '3 hours',         now() - interval '2 hours', 0, null, null),
 -- hosted by u39, deleted while the api migration is missing
 ('Q_premigration', 'u39', 'HAS_ENDED', now() - interval '5 hours', now() - interval '4 hours', 0, null, null);
INSERT INTO post (id, user_id, title, payment, accessibility, ask_to_join, name, latitude, longitude,
                  needs_locational_confirmation, sent_starting_soon_notification, status, from_date, to_date,
                  created_at, currency_id, club_id)
SELECT id, host, id, payment, 'PUBLIC', false, 'Place', 42.663, 23.388, false, false, status, from_date, to_date,
       now() - interval '200 days', currency_id, club_id
FROM fx;

-- (post, user, type 0=HOST 1=CO_HOST 2=NORMAL, status)
CREATE TEMP TABLE px (post text, usr text, typ int, st text);
INSERT INTO px VALUES
 ('A_arrival','u0',0,'ARRIVED'), ('A_arrival','u1',2,'ARRIVED'), ('A_arrival','u2',2,'NONE'),
 ('A_arrival','u3',2,'NONE'), ('A_arrival','u4',2,'NOT_SHOWN'), ('A_arrival','ud',2,'ARRIVED'),
 ('B_rating','u0',0,'ARRIVED'), ('B_rating','u5',2,'NONE'), ('B_rating','u6',2,'NONE'), ('B_rating','u7',1,'NONE'),
 ('C_hostonly','u0',0,'ARRIVED'), ('C_hostonly','u5',2,'NONE'), ('C_hostonly','u6',2,'NONE'),
 ('D_twopeople','u0',0,'ARRIVED'), ('D_twopeople','u1',2,'ARRIVED'),
 ('E_started','u0',0,'ARRIVED'), ('E_started','u1',2,'ARRIVED'), ('E_started','u2',2,'ARRIVED'),
 ('H_ticketed','u0',0,'ARRIVED'), ('H_ticketed','u1',2,'ARRIVED'), ('H_ticketed','u2',2,'NONE'),
 ('J_old','u0',0,'ARRIVED'), ('J_old','u1',2,'ARRIVED'), ('J_old','u2',2,'ARRIVED'),
 ('K_recent','u0',0,'ARRIVED'), ('K_recent','u8',2,'ARRIVED'), ('K_recent','u9',2,'NONE'),
 ('O_lapsed','u0',0,'ARRIVED'), ('O_lapsed','u30',2,'ARRIVED'), ('O_lapsed','u31',2,'ARRIVED'),
 ('P_deleted','u40',0,'ARRIVED'), ('P_deleted','u32',2,'ARRIVED'), ('P_deleted','u33',2,'NONE'),
 ('Q_premigration','u39',0,'ARRIVED'), ('Q_premigration','u34',2,'ARRIVED'), ('Q_premigration','u35',2,'NONE'),
 ('F_big','u0',0,'ARRIVED'), ('F_big','u11',2,'ARRIVED');
INSERT INTO px SELECT 'F_big', 'u' || g, 2, 'NONE' FROM generate_series(12, 22) g;
INSERT INTO post_participant (id, post_id, user_id, type, location_status)
SELECT post || ':' || usr, post, usr, typ, st FROM px;

INSERT INTO rating (id, user_id, post_id, value) VALUES
 ('rB5', 'u5', 'B_rating', 4), ('rB0', 'u0', 'B_rating', 5), ('rC0', 'u0', 'C_hostonly', 5),
 ('rA1', 'u1', 'A_arrival', 3), ('rA2', 'u2', 'A_arrival', 5);
INSERT INTO participation_rating (id, from_user_id, to_user_id, liked, post_id) VALUES
 ('l1', 'u1', 'u2', true, 'A_arrival'), ('l2', 'u1', 'u4', true, 'A_arrival'),
 ('l5', 'u5', 'u6', true, 'B_rating'),
 ('l6', 'u11', 'u12', true, 'F_big'), ('l7', 'u11', 'u13', true, 'F_big'), ('l8', 'u12', 'u13', true, 'F_big'),
 ('l9', 'u32', 'u33', true, 'P_deleted');
INSERT INTO event_ticket (id, post_id, name, price, is_active) VALUES
 ('t1', 'H_ticketed', 'Free', 0, true), ('t2', 'H_ticketed', 'VIP', 20, true);

-- A: u1 paid 10 BGN; u2 paid, then was refunded in full with the fee; u3 was only authorized.
-- u5 paid the club's first monthly payment.
INSERT INTO stripe_charge (id, payment_intent_id, post_id, club_id, tier_id, user_id, is_refunded, type_of_charge,
                           created_at, amount, application_fee, currency, paid_at,
                           amount_refunded, application_fee_refunded, refunded_at, stripe_subscription_id)
VALUES ('ch_1', 'pi_1', 'A_arrival', null, null, 'u1', false, 'regular', now() - interval '3 days',
        1000, 50, 'bgn', now() - interval '3 days', null, null, null, null),
       ('ch_2', 'pi_2', 'A_arrival', null, null, 'u2', true, 'regular', now() - interval '3 days',
        1000, 50, 'bgn', now() - interval '3 days', 1000, 50, now() - interval '1 day', null),
       ('ch_3', 'pi_3', 'A_arrival', null, null, 'u3', false, 'regular', now() - interval '3 days',
        null, null, null, null, null, null, null, null),
       ('ch_sub', 'pi_sub', null, 'club-1', 'tier-1', 'u5', false, 'club_subscription', now() - interval '40 days',
        500, 25, 'eur', now() - interval '40 days', null, null, null, 'stripe_sub_5');

-- u5 canceled; u6's cancellation was taken back before it was sent; ud's account is gone.
INSERT INTO club_subscription_cancellation (id, stripe_subscription_id, subscription_id, user_id, club_id, tier_id,
                                            tier_name, monthly_price, currency, reason, subscribed_at, canceled_at,
                                            revoked_at)
VALUES ('cc5', 'stripe_sub_5', 'sub-5', 'u5', 'club-1', 'tier-1', 'Gold', 5, 'EUR', 'member_canceled',
        now() - interval '40 days', now() - interval '1 hour', null),
       ('cc6', 'stripe_sub_6', 'sub-6', 'u6', 'club-1', 'tier-1', 'Gold', 5, 'EUR', 'declined_price_change',
        now() - interval '40 days', now() - interval '2 hours', now() - interval '1 hour'),
       ('ccd', 'stripe_sub_d', 'sub-d', 'ud', 'club-1', 'tier-1', 'Gold', 5, 'EUR', 'kicked',
        now() - interval '40 days', now() - interval '3 hours', null);
