import { sql } from "../config/database.js";
import { AWAITING_REVIEW, LIVE_REGISTRATIONS } from "../models/profile.model.js";

const WEEK = "created_at >= NOW() - INTERVAL '7 days'";
const MONTH = "created_at >= date_trunc('month', NOW())";
const QUARTER = "created_at >= NOW() - INTERVAL '3 months'";

async function one(query, params = []) {
  const rows = await sql(query, params);
  return rows[0] ?? {};
}

/**
 * Every count/sum here is a real query against existing tables — nothing is
 * fabricated. Deltas (e.g. "N new this week") are only included when they
 * come from an actual timestamp on the row; metrics with no underlying data
 * source (page views, login events, booking flags) are intentionally left
 * off rather than invented.
 */
export async function getDashboardStats() {
  const [
    temples,
    artists,
    dharamshalas,
    donations,
    communities,
    events,
    blogPosts,
    users,
    pendingRegistrations,
    organisations,
    ads,
    volunteers,
  ] = await Promise.all([
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${WEEK})::int AS new_this_week
       FROM ${LIVE_REGISTRATIONS} WHERE type = 'temple' AND status = 'approved'`,
    ),
    one(
      `SELECT COUNT(*)::int AS total,
              (SELECT COUNT(*)::int FROM ${LIVE_REGISTRATIONS} WHERE type IN ('artist','dancer','musician') AND ${AWAITING_REVIEW}) AS pending_approval
       FROM ${LIVE_REGISTRATIONS} WHERE type IN ('artist','dancer','musician') AND status = 'approved'`,
    ),
    one(
      `SELECT COUNT(*)::int AS total
       FROM ${LIVE_REGISTRATIONS} WHERE type = 'dharamshala' AND status = 'approved'`,
    ),
    one(
      `SELECT COALESCE(SUM(amount_in_rupees), 0)::numeric AS total,
              COALESCE(SUM(amount_in_rupees) FILTER (WHERE ${MONTH}), 0)::numeric AS this_month,
              COALESCE(SUM(amount_in_rupees) FILTER (WHERE created_at >= date_trunc('month', NOW()) - INTERVAL '1 month' AND created_at < date_trunc('month', NOW())), 0)::numeric AS last_month
       FROM donations WHERE status = 'paid'`,
    ),
    one(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(member_count), 0)::int AS members,
              COALESCE(SUM(daily_discussions), 0)::int AS daily_discussions
       FROM communities WHERE is_active = TRUE`,
    ),
    one(
      `SELECT COUNT(*)::int AS total
       FROM events WHERE is_published = TRUE AND (end_date IS NULL OR end_date >= NOW())`,
    ),
    one(`SELECT COUNT(*)::int AS total FROM blog_posts WHERE is_published = TRUE`),
    one(`SELECT COUNT(*)::int AS total FROM users WHERE deleted_at IS NULL`),
    one(`SELECT COUNT(*)::int AS total FROM ${LIVE_REGISTRATIONS} WHERE ${AWAITING_REVIEW}`),
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${MONTH})::int AS new_this_month
       FROM organisations WHERE is_active = TRUE`,
    ),
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${WEEK})::int AS new_this_week
       FROM ads WHERE is_active = TRUE`,
    ),
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${QUARTER})::int AS new_this_quarter
       FROM event_volunteers`,
    ),
  ]);

  return {
    temples: { total: temples.total ?? 0, newThisWeek: temples.new_this_week ?? 0 },
    artists: { total: artists.total ?? 0, pendingApproval: artists.pending_approval ?? 0 },
    dharamshalas: { total: dharamshalas.total ?? 0 },
    donations: {
      totalRupees: Number(donations.total ?? 0),
      thisMonthRupees: Number(donations.this_month ?? 0),
      lastMonthRupees: Number(donations.last_month ?? 0),
    },
    communities: {
      total: communities.total ?? 0,
      members: communities.members ?? 0,
      dailyDiscussions: communities.daily_discussions ?? 0,
    },
    events: { activeOrUpcoming: events.total ?? 0 },
    blogPosts: { published: blogPosts.total ?? 0 },
    users: { total: users.total ?? 0 },
    registrations: { pending: pendingRegistrations.total ?? 0 },
    organisations: { total: organisations.total ?? 0, newThisMonth: organisations.new_this_month ?? 0 },
    ads: { active: ads.total ?? 0, newThisWeek: ads.new_this_week ?? 0 },
    volunteers: { total: volunteers.total ?? 0, newThisQuarter: volunteers.new_this_quarter ?? 0 },
  };
}

/**
 * The last 12 calendar months, oldest first, zero-filled: the money received as seva (paid donations), as membership (paid
 * member upgrades less refunds, and designation fees the team recorded) and as registration fees, and the new accounts.
 * A part whose table is not there yet counts as nothing.
 */
export async function getDonationTrends() {
  const since = `date_trunc('month', NOW()) - INTERVAL '11 months'`;
  const monthly = (text) =>
    sql(text).catch((error) => {
      if (error?.code === "42P01" || error?.code === "42703") return [];
      throw error;
    });
  const [seva, registration, membership, signups] = await Promise.all([
    monthly(`SELECT date_trunc('month', created_at) AS month_start, SUM(amount_in_rupees)::float8 AS total
               FROM donations WHERE status = 'paid' AND created_at >= ${since} GROUP BY 1`),
    // the registration fee paid when signing up
    monthly(`SELECT date_trunc('month', COALESCE(paid_at, created_at)) AS month_start, SUM(amount_in_rupees)::float8 AS total
               FROM registration_payments WHERE status = 'paid' AND COALESCE(paid_at, created_at) >= ${since} GROUP BY 1`),
    // membership: paid member upgrades (less refunds) and the payments the team recorded for designations
    monthly(`SELECT month_start, SUM(total)::float8 AS total FROM (
               SELECT date_trunc('month', paid_at) AS month_start, payable - refunded_amount AS total FROM member_upgrades
                WHERE paid_at IS NOT NULL AND paid_at >= ${since}
               UNION ALL
               SELECT date_trunc('month', received_at), amount FROM payment_records
                WHERE status = 'verified' AND method <> 'complimentary' AND received_at >= ${since}
             ) money GROUP BY 1`),
    monthly(`SELECT date_trunc('month', created_at) AS month_start, COUNT(*)::int AS total
               FROM users WHERE deleted_at IS NULL AND role <> 'admin' AND created_at >= ${since} GROUP BY 1`),
  ]);
  const byMonth = (rows) => new Map(rows.map((row) => [new Date(row.month_start).toISOString().slice(0, 7), Number(row.total)]));
  const [sevaBy, registrationBy, membershipBy, signupsBy] = [byMonth(seva), byMonth(registration), byMonth(membership), byMonth(signups)];
  const rupees = (map, key) => Math.max(0, Math.round(map.get(key) ?? 0));

  const months = [];
  const cursor = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  cursor.setUTCMonth(cursor.getUTCMonth() - 11);

  for (let i = 0; i < 12; i += 1) {
    const key = cursor.toISOString().slice(0, 7);
    months.push({
      month: cursor.toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
      year: cursor.getUTCFullYear(),
      totalRupees: sevaBy.get(key) ?? 0,
      registrationRupees: rupees(registrationBy, key),
      membershipRupees: rupees(membershipBy, key),
      signups: signupsBy.get(key) ?? 0,
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  return months;
}

/** Merges the most recent rows from a few tables into one reverse-chronological feed. */
export async function getActivityFeed(limit = 10) {
  const rows = await sql(
    `SELECT * FROM (
       (SELECT 'temple_listed' AS kind, display_name AS actor, created_at
          FROM ${LIVE_REGISTRATIONS} WHERE type = 'temple' AND status = 'approved'
          ORDER BY created_at DESC LIMIT 5)
       UNION ALL
       (SELECT 'donation_received' AS kind, CASE WHEN anonymous THEN 'Anonymous' ELSE donor_name END AS actor, created_at
          FROM donations WHERE status = 'paid'
          ORDER BY created_at DESC LIMIT 5)
       UNION ALL
       (SELECT 'blog_submitted' AS kind, title AS actor, created_at
          FROM blog_posts
          ORDER BY created_at DESC LIMIT 5)
       UNION ALL
       (SELECT 'artist_approval_requested' AS kind, display_name AS actor, created_at
          FROM ${LIVE_REGISTRATIONS} WHERE type IN ('artist','dancer','musician') AND ${AWAITING_REVIEW}
          ORDER BY created_at DESC LIMIT 5)
     ) feed
     ORDER BY created_at DESC
     LIMIT $1`,
    [limit],
  );

  const messages = {
    temple_listed: (actor) => `New temple listed: ${actor}`,
    donation_received: (actor) => `${actor === "Anonymous" ? "Anonymous donation" : `Donation from ${actor}`} received`,
    blog_submitted: (actor) => `New blog post submitted: ${actor}`,
    artist_approval_requested: (actor) => `Artist approval requested by ${actor}`,
  };

  return rows.map((row) => ({
    kind: row.kind,
    message: messages[row.kind](row.actor),
    createdAt: row.created_at,
  }));
}

/**
 * The money received day by day (India time) over the last 24 months, by kind: seva (paid donations), membership (paid
 * member upgrades less refunds, and designation fees the team recorded) and registration fees. Only the days with money
 * are listed, oldest first; the admin adds them up by day, month or any range it shows. A missing table counts as nothing.
 */
export async function getMoneyDays() {
  const day = (column) => `(${column} AT TIME ZONE 'Asia/Kolkata')::date`;
  const since = `date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') - INTERVAL '23 months'`;
  const rows = await sql(`
    SELECT to_char(d, 'YYYY-MM-DD') AS date,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'seva'), 0)::float8 AS seva,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'membership'), 0)::float8 AS membership,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'registration'), 0)::float8 AS registration
      FROM (
        SELECT ${day("COALESCE(paid_at, created_at)")} AS d, 'seva' AS kind, amount_in_rupees AS amount FROM donations WHERE status = 'paid'
        UNION ALL
        SELECT ${day("COALESCE(paid_at, created_at)")}, 'registration', amount_in_rupees FROM registration_payments WHERE status = 'paid'
        UNION ALL
        SELECT ${day("paid_at")}, 'membership', payable - refunded_amount FROM member_upgrades WHERE paid_at IS NOT NULL
        UNION ALL
        SELECT ${day("received_at")}, 'membership', amount FROM payment_records WHERE status = 'verified' AND method <> 'complimentary'
      ) money
     WHERE d >= ${since}
     GROUP BY d ORDER BY d`).catch((error) => {
    if (error?.code === "42P01" || error?.code === "42703") return null;
    throw error;
  });
  return rows?.map((r) => ({ date: r.date, seva: Math.round(r.seva), membership: Math.round(r.membership), registration: Math.round(r.registration) })) ?? null;
}

/**
 * New accounts day by day (India time) over the last 24 months, oldest first: only the days with sign-ups are listed. The
 * admin shows today's count and adds them up for any time it charts.
 */
export async function getSignupDays() {
  const rows = await sql(`
    SELECT to_char((created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS date, COUNT(*)::int AS count
      FROM users
     WHERE deleted_at IS NULL AND role <> 'admin'
       AND created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') - INTERVAL '23 months'
     GROUP BY 1 ORDER BY 1`).catch((error) => {
    if (error?.code === "42P01" || error?.code === "42703") return null;
    throw error;
  });
  return rows?.map((r) => ({ date: r.date, count: Number(r.count) })) ?? null;
}
