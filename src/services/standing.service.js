import { sql } from "../config/database.js";
import { getRegistrationFee } from "../config/plans.js";
import { ROLES } from "../config/roles.js";
import { mainAccountIdNow } from "./referrals.service.js";

/**
 * What a person is, in two parts:
 *
 *   isDevotee  everyone on the website has the role devotee; they count as a Devotee once the registration fee is paid.
 *   tags       everything else about them, which is never a role: their posts in the teams (from a membership upgrade or an
 *              appointment), their art (artist, dancer, musician), the place they registered, and volunteering.
 */
const LABELS = { artist: "Artist", dancer: "Dancer", musician: "Musician", temple: "Temple", dharamshala: "Dharamshala", mandal: "Mandal" };
const ARTS = new Set(["artist", "dancer", "musician"]);

/** @returns {Promise<Map<string, { isDevotee: boolean, tags: { kind: "post"|"art"|"place"|"volunteer", label: string }[] }>>} */
export async function standingOf(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const [{ minimum }, main, people, posts, registrations] = await Promise.all([
    getRegistrationFee(),
    mainAccountIdNow().catch(() => null),
    sql(
      `SELECT u.id, u.role::text AS role, EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id) AS volunteer,
              (SELECT COALESCE(SUM(p.net_amount_in_rupees), 0)::float8 FROM registration_payments p WHERE p.user_id = u.id AND p.status = 'paid') AS paid
         FROM users u WHERE u.id = ANY($1::uuid[])`,
      [unique],
    ),
    sql(
      `SELECT a.user_id, d.name AS designation, b.name AS place
         FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
        WHERE a.user_id = ANY($1::uuid[]) AND a.status = 'approved' AND (a.valid_until IS NULL OR a.valid_until > NOW())
        ORDER BY d.rank, a.decided_at DESC`,
      [unique],
    ).catch(() => []),
    sql(
      `SELECT DISTINCT user_id, type::text AS type FROM all_registrations WHERE user_id = ANY($1::uuid[]) AND status = 'approved' ORDER BY type`,
      [unique],
    ),
  ]);
  const standing = new Map();
  for (const u of people) {
    const admin = u.role === ROLES.ADMIN;
    standing.set(u.id, { isDevotee: !admin && (u.id === main || Number(u.paid) >= minimum), tags: [] });
    if (u.volunteer) standing.get(u.id).volunteer = true;
  }
  for (const p of posts) standing.get(p.user_id)?.tags.push({ kind: "post", label: `${p.designation}, ${p.place}` });
  for (const r of registrations) standing.get(r.user_id)?.tags.push({ kind: ARTS.has(r.type) ? "art" : "place", label: LABELS[r.type] ?? r.type });
  for (const s of standing.values()) {
    if (s.volunteer) s.tags.push({ kind: "volunteer", label: "Volunteer" });
    delete s.volunteer;
  }
  return standing;
}

/** The same for one person. */
export const standingOfOne = async (id) => (await standingOf([id])).get(id) ?? { isDevotee: false, tags: [] };
