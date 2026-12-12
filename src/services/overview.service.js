import { sql } from "../config/database.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { teamName } from "../utils/teamName.js";
import { MAIN_DEVOTEE_ID, mainAccountIdNow } from "./referrals.service.js";

/**
 * The numbers at the top of a person's profile, each read from its own records (never stored twice): membership, team,
 * points, referrals, seva, events, certificates and verification. A part whose tables do not exist yet (before a
 * migration) is simply left out, so the profile still opens.
 */

const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";
const safe = async (work, fallback) => {
  try {
    return await work();
  } catch (error) {
    if (missingSchema(error)) return fallback;
    throw error;
  }
};
const one = async (text, params) => (await sql(text, params))[0] ?? null;

export async function overviewFor(userId) {
  const user = await one(
    `SELECT id, full_name, email, mobile, location, avatar_url, created_at, member_no, card_code, is_verified, email_verified_at, mobile_verified_at,
            COALESCE((to_jsonb(u) ->> 'whatsapp_same')::boolean, TRUE) AS whatsapp_same, to_jsonb(u) ->> 'whatsapp' AS whatsapp,
            to_jsonb(u) ->> 'whatsapp_verified_number' AS whatsapp_verified_number
       FROM users u WHERE id = $1`,
    [userId],
  ).catch(async (error) => {
    if (!missingSchema(error)) throw error;
    return one(`SELECT id, full_name, email, mobile, location, avatar_url, created_at, is_verified FROM users WHERE id = $1`, [userId]);
  });
  if (!user) return null;

  const [membership, plan, team, points, referrals, seva, events, certificates, mainId, upgrade] = await Promise.all([
    // a paid membership runs a year from the first payment (as the card says)
    safe(
      () =>
        one(
          `SELECT MIN(paid_at) AS valid_from, MIN(paid_at) + INTERVAL '1 year' AS valid_until FROM registration_payments
            WHERE user_id = $1 AND status = 'paid' AND net_amount_in_rupees > 0`,
          [userId],
        ),
      null,
    ),
    safe(() => one(`SELECT p.name, p.slug FROM users u JOIN membership_plans p ON p.id = u.membership_plan_id WHERE u.id = $1`, [userId]), null),
    safe(
      () =>
        sql(
          `SELECT a.id, a.status, a.valid_until, d.name AS designation, b.name AS body, b.type AS body_type, b.team
             FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
            WHERE a.user_id = $1 AND a.status IN ('approved', 'pending_payment', 'pending_approval') ORDER BY a.status = 'approved' DESC, d.rank`,
          [userId],
        ),
      [],
    ),
    safe(
      () =>
        one(
          `SELECT ROUND(COALESCE(SUM(l.points), 0), 3)::float8 AS total FROM referral_ledger l
            WHERE l.user_id = $1 AND l.status = 'credited'
              AND (l.kind <> 'referral' OR NOT EXISTS (SELECT 1 FROM users n WHERE n.id = l.related_user_id AND n.deleted_at IS NOT NULL))`,
          [userId],
        ),
      null,
    ),
    safe(() => one(`SELECT COUNT(*)::int AS n FROM referrals r JOIN users x ON x.id = r.referred_user_id AND x.deleted_at IS NULL WHERE r.referrer_id = $1`, [userId]), null),
    safe(
      () =>
        one(
          `SELECT COUNT(*) FILTER (WHERE status = 'verified')::int AS verified,
                  COUNT(*) FILTER (WHERE status IN ('joined', 'reported'))::int AS waiting,
                  COALESCE(SUM(hours) FILTER (WHERE status = 'verified'), 0)::float AS hours
             FROM seva_participations WHERE user_id = $1`,
          [userId],
        ),
      null,
    ),
    safe(
      () =>
        one(
          `SELECT COUNT(*) FILTER (WHERE r.status IN ('pending', 'approved'))::int AS joined,
                  COUNT(*) FILTER (WHERE r.status = 'approved' AND COALESCE(e.end_date, e.start_date) >= NOW())::int AS upcoming
             FROM event_registrations r JOIN events e ON e.id = r.event_id WHERE r.user_id = $1`,
          [userId],
        ),
      null,
    ),
    safe(() => one(`SELECT COUNT(*) FILTER (WHERE status = 'issued')::int AS issued, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending FROM certificates WHERE user_id = $1`, [userId]), null),
    mainAccountIdNow(),
    // the level they upgraded to, while its year runs (loaded here so the two services do not import each other)
    safe(async () => (await import("./upgrades.service.js")).termOf(userId), null),
  ]);

  return {
    userId: user.id,
    // the main account heads the foundation: number one
    devoteeId: mainId === user.id ? MAIN_DEVOTEE_ID : user.member_no ? `SJ-${new Date(user.created_at).getFullYear()}-${String(user.member_no).padStart(5, "0")}` : user.card_code ? `SJ-${user.card_code}` : null,
    fullName: user.full_name,
    email: user.email,
    mobile: user.mobile,
    location: user.location,
    avatarUrl: user.avatar_url,
    joinedAt: user.created_at,
    verification: {
      account: Boolean(user.is_verified),
      email: Boolean(user.email_verified_at),
      mobile: Boolean(user.mobile_verified_at),
      // WhatsApp on the mobile number goes with the mobile; a number of its own is verified on its own
      whatsapp: user.whatsapp_same === false ? Boolean(user.whatsapp && user.whatsapp_verified_number === user.whatsapp) : Boolean(user.mobile_verified_at),
    },
    membership: membership?.valid_from ? { validFrom: membership.valid_from, validUntil: membership.valid_until, active: new Date(membership.valid_until) > new Date() } : null,
    category: plan ? { name: plan.name, slug: plan.slug } : upgrade ? { name: upgrade.levelName, slug: null } : null,
    upgrade: upgrade ? { level: upgrade.levelName, designation: upgrade.designation, area: upgrade.area, until: upgrade.until } : null,
    team: team.map(rowToEntity).map(({ bodyType, ...post }) => ({ ...post, teamName: teamName(post.team, bodyType) })),
    points: points?.total ?? null,
    referrals: referrals?.n ?? 0,
    seva: seva ? { verified: seva.verified, waiting: seva.waiting, hours: seva.hours } : null,
    events: events ? { joined: events.joined, upcoming: events.upcoming } : null,
    certificates: certificates ? { issued: certificates.issued, pending: certificates.pending } : null,
  };
}

/** The reviews a person has written, with their events, newest first. */
export async function reviewsOf(userId) {
  return safe(
    async () =>
      (
        await sql(
          `SELECT rv.id, rv.rating, rv.body, rv.status, rv.created_at, rv.updated_at, e.title AS event_title, e.slug AS event_slug, e.start_date AS event_date
             FROM event_reviews rv JOIN events e ON e.id = rv.event_id WHERE rv.user_id = $1 ORDER BY rv.created_at DESC`,
          [userId],
        )
      ).map(rowToEntity),
    [],
  );
}
