import { sql } from "../config/database.js";
import { NotificationModel } from "./notification.model.js";
import { isVolunteerOnly } from "../services/access.service.js";

/**
 * What one successful referral is worth: the person who owns the code earns REFERRAL_POINTS, and the new person who used it
 * earns WELCOME_POINTS. Each row keeps the points it gave, so changing these never rewrites history.
 */
export const REFERRAL_POINTS = 100;
export const WELCOME_POINTS = 50;

const CODE = /^[A-Z0-9]{4,20}$/;

/** "sj-ab12 cd" -> "SJAB12CD"; null when it cannot be a code at all. */
export function normaliseCode(value) {
  const code = String(value ?? "").toUpperCase().replace(/[\s-]+/g, "");
  return CODE.test(code) ? code : null;
}

/** The database has not had migration 054 yet: referrals are simply not there, and nothing else must break because of it. */
export const isMissingSchema = (error) => error?.code === "42703" || error?.code === "42P01";

/** An account that may hand out its code: it exists, and is not deleted or suspended. */
const ACTIVE = "deleted_at IS NULL AND is_blocked = FALSE";

/**
 * The people `userId` has referred. Deleted accounts leave the list and the total, so the points always match the people shown
 * (and making and deleting accounts earns nothing).
 */
const REFERRED_BY = `FROM referrals r JOIN users u ON u.id = r.referred_user_id AND u.deleted_at IS NULL WHERE r.referrer_id = $1`;

/**
 * Whose code this is: today's code, or one they used before and changed (old links and QR codes keep working). Before
 * migration 066 there are no old codes.
 */
export async function ownerIdOf(code) {
  try {
    const [row] = await sql(
      `SELECT id FROM users WHERE referral_code = $1
       UNION ALL SELECT id FROM users WHERE referral_code_2 = $1
       UNION ALL SELECT user_id FROM referral_code_aliases WHERE code = $1
       LIMIT 1`,
      [code],
    );
    return row?.id ?? null;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    // before migration 072 there is no second code
    try {
      const [row] = await sql(
        `SELECT id FROM users WHERE referral_code = $1 UNION ALL SELECT user_id FROM referral_code_aliases WHERE code = $1 LIMIT 1`,
        [code],
      );
      return row?.id ?? null;
    } catch (again) {
      if (!isMissingSchema(again)) throw again;
    }
    const [row] = await sql(`SELECT id FROM users WHERE referral_code = $1`, [code]);
    return row?.id ?? null;
  }
}

export const ReferralModel = {
  async findOwner(code) {
    const ownerId = await ownerIdOf(code);
    if (!ownerId) return null;
    // an admin account's code never works: admins are not part of the website
    const [row] = await sql(`SELECT id, full_name, email, mobile FROM users WHERE id = $1 AND ${ACTIVE} AND role <> 'admin'`, [ownerId]);
    // A volunteer-only account has no Refer & Earn, so its code does not work until the account opens fully.
    if (!row || (await isVolunteerOnly(row.id))) return null;
    return { id: row.id, fullName: row.full_name, email: row.email, mobile: row.mobile };
  },

  /**
   * Credits both sides for the new account `userId`: the owner of `code` and the new person. Safe to call again: a person
   * counts only once. Returns true when points were given.
   */
  async redeem(code, userId) {
    const ownerId = await ownerIdOf(code);
    if (!ownerId) return false;
    const [row] = await sql(
      `INSERT INTO referrals (referrer_id, referred_user_id, code, points, referred_points)
       SELECT o.id, n.id, $1::varchar, $3::int, $4::int FROM users o, users n
        WHERE o.id = $5::uuid AND o.deleted_at IS NULL AND o.is_blocked = FALSE
          AND n.id = $2::uuid AND o.id <> n.id
       ON CONFLICT (referred_user_id) DO NOTHING
       RETURNING referrer_id, points, referred_points, (SELECT full_name FROM users WHERE id = $2::uuid) AS name`,
      [code, userId, REFERRAL_POINTS, WELCOME_POINTS, ownerId],
    );
    if (!row) return false;
    await NotificationModel.notify(row.referrer_id, {
      kind: "success",
      category: "system",
      title: `You earned ${row.points} points`,
      message: `${row.name} joined Shyam Jagat Foundation with your referral code. Jai Shri Shyam!`,
      link: "/profile#referrals",
      dedupeKey: `referral:${userId}`,
    });
    await NotificationModel.notify(userId, {
      kind: "success",
      category: "system",
      title: `Welcome! You earned ${row.referred_points} points`,
      message: "You joined Shyam Jagat Foundation with a referral code. Share your own code to earn more. Jai Shri Shyam!",
      link: "/profile#referrals",
      dedupeKey: `referral-welcome:${userId}`,
    });
    return true;
  },

  /**
   * A person's code, points and the people who used the code (as short cards: never an email or a phone number). The total
   * is what their code has earned plus what they were given for joining with someone else's.
   */
  async summaryFor(userId) {
    const [owner] = await sql(`SELECT referral_code FROM users WHERE id = $1`, [userId]);
    const rows = await sql(
      `SELECT r.points, r.created_at, u.id, u.full_name, u.avatar_url, u.location, u.is_verified, u.is_member,
              u.card_code, u.card_enabled, u.is_blocked,
              COALESCE((SELECT json_agg(DISTINCT a.type::text) FROM all_registrations a WHERE a.user_id = u.id AND a.status = 'approved'), '[]'::json) AS types,
              EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id AND v.status = 'approved') AS is_volunteer
       ${REFERRED_BY} ORDER BY r.created_at DESC`,
      [userId],
    );
    // The welcome points stay even if the person who invited them has since left; only the name is no longer shown.
    const [joined] = await sql(
      `SELECT r.referred_points, r.created_at, o.id, o.full_name
         FROM referrals r LEFT JOIN users o ON o.id = r.referrer_id AND o.deleted_at IS NULL
        WHERE r.referred_user_id = $1`,
      [userId],
    );
    const referralPoints = rows.reduce((sum, row) => sum + row.points, 0);
    const welcomeEarned = joined?.referred_points ?? 0;
    return {
      code: owner?.referral_code ?? null,
      pointsPerReferral: REFERRAL_POINTS,
      welcomePoints: WELCOME_POINTS,
      points: referralPoints + welcomeEarned,
      referralPoints,
      welcomeEarned,
      count: rows.length,
      invitedBy: joined?.id ? { id: joined.id, name: joined.full_name, joinedAt: joined.created_at } : null,
      people: rows.map((row) => ({
        id: row.id,
        name: row.full_name,
        photoUrl: row.avatar_url ?? null,
        location: row.location ?? null,
        verified: Boolean(row.is_verified),
        isMember: Boolean(row.is_member),
        isVolunteer: Boolean(row.is_volunteer),
        types: row.types ?? [],
        // A link to their card only while they are sharing it.
        cardCode: row.card_enabled && !row.is_blocked ? row.card_code : null,
        points: row.points,
        joinedAt: row.created_at,
      })),
    };
  },

  /** For the admin: every account's code, points and number of referrals, and the latest referrals. */
  async overview() {
    const people = await sql(
      `SELECT u.id, u.full_name, u.email, u.mobile, u.avatar_url, u.referral_code,
              (COALESCE(s.points, 0) + COALESCE(mine.referred_points, 0))::int AS points, COALESCE(s.count, 0)::int AS count,
              o.id AS invited_by_id, o.full_name AS invited_by_name
         FROM users u
         LEFT JOIN (
           SELECT r.referrer_id, SUM(r.points) AS points, COUNT(*) AS count
             FROM referrals r JOIN users n ON n.id = r.referred_user_id AND n.deleted_at IS NULL
            GROUP BY r.referrer_id
         ) s ON s.referrer_id = u.id
         LEFT JOIN referrals mine ON mine.referred_user_id = u.id
         LEFT JOIN users o ON o.id = mine.referrer_id AND o.deleted_at IS NULL
        WHERE u.deleted_at IS NULL
        ORDER BY points DESC, u.created_at DESC`,
    );
    const recent = await sql(
      `SELECT r.id, r.points, r.referred_points, r.created_at, r.code, o.id AS referrer_id, o.full_name AS referrer_name,
              n.id AS referred_id, n.full_name AS referred_name
         FROM referrals r
         JOIN users o ON o.id = r.referrer_id AND o.deleted_at IS NULL
         JOIN users n ON n.id = r.referred_user_id AND n.deleted_at IS NULL
        ORDER BY r.created_at DESC LIMIT 50`,
    );
    const list = people.map((row) => ({
      userId: row.id,
      name: row.full_name,
      email: row.email,
      mobile: row.mobile,
      avatarUrl: row.avatar_url ?? null,
      code: row.referral_code,
      points: row.points,
      count: row.count,
      invitedBy: row.invited_by_id ? { id: row.invited_by_id, name: row.invited_by_name } : null,
    }));
    return {
      pointsPerReferral: REFERRAL_POINTS,
      welcomePoints: WELCOME_POINTS,
      totals: {
        referrals: list.reduce((sum, p) => sum + p.count, 0),
        points: list.reduce((sum, p) => sum + p.points, 0),
        referrers: list.filter((p) => p.count > 0).length,
      },
      people: list,
      recent: recent.map((row) => ({
        id: row.id,
        points: row.points,
        referredPoints: row.referred_points,
        code: row.code,
        createdAt: row.created_at,
        referrer: { id: row.referrer_id, name: row.referrer_name },
        referred: { id: row.referred_id, name: row.referred_name },
      })),
    };
  },
};
