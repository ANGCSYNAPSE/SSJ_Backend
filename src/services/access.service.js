import { sql } from "../config/database.js";

/**
 * A volunteer-only account: it registered as a volunteer (free) and has done nothing else yet. It has not paid the
 * membership fee, given a seva, or registered as an artist, temple or anything else. Such an account gets a short
 * profile and no Refer & Earn. Doing any one of those things opens the full account, by itself, with nothing to switch.
 */
const QUERY = (sevaOwner) => `
  SELECT EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id)
     AND NOT COALESCE(u.is_member, FALSE)
     AND NOT EXISTS (SELECT 1 FROM registration_payments p WHERE p.user_id = u.id AND p.status = 'paid')
     AND NOT EXISTS (SELECT 1 FROM all_registrations a WHERE a.user_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM donations d WHERE d.status = 'paid' AND ${sevaOwner})
     AS volunteer_only
    FROM users u WHERE u.id = $1`;

export async function isVolunteerOnly(userId) {
  let rows;
  try {
    rows = await sql(QUERY("(d.user_id = u.id OR (d.user_id IS NULL AND lower(d.email) = lower(u.email)))"), [userId]);
  } catch (error) {
    if (error?.code !== "42703") throw error;
    // Before migration 056 a seva belongs to whoever gave it with the account's email.
    rows = await sql(QUERY("lower(d.email) = lower(u.email)"), [userId]);
  }
  return Boolean(rows[0]?.volunteer_only);
}
