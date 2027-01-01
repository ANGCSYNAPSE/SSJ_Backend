import { sql } from "../config/database.js";

/**
 * Who the team has taken off the Artists page. Kept in the site's settings as a list of page ids (a registration's id, or an
 * approved role request's id), so an artist can be taken off and put back without touching their registration.
 */
const HIDDEN_KEY = "artist_directory_hidden";

export async function hiddenArtists() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [HIDDEN_KEY]).catch(() => []);
  return new Set(Array.isArray(row?.value) ? row.value.filter((id) => typeof id === "string") : []);
}

/** Takes one artist off the Artists page (listed false) or puts them back (listed true). */
export async function setArtistListed(id, listed, adminId) {
  const hidden = await hiddenArtists();
  if (listed) hidden.delete(id);
  else hidden.add(id);
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [HIDDEN_KEY, JSON.stringify([...hidden]), adminId],
  );
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'artist_directory', $3, $4::jsonb)`, [
    adminId,
    listed ? "artist.listed" : "artist.unlisted",
    id,
    JSON.stringify({ listed }),
  ]).catch(() => {});
  return !hidden.has(id);
}

/** The approved people of artist roles made in the Role Manager (their page id is the request's id). */
export const CUSTOM_ARTISTS_SQL = `SELECT r.id, r.user_id, r.form_id, r.role, r.created_at, r.submission, u.full_name, u.avatar_url, f.icon, f.theme, f.name_hi, f.showcase, f.role_group,
    COALESCE((f.showcase->>'listed')::boolean, true) AS role_listed
  FROM custom_role_requests r JOIN profile_forms f ON f.id=r.form_id
  JOIN users u ON u.id=r.user_id
  WHERE r.status='approved' AND f.artist_group AND f.active AND r.submission IS NOT NULL
    AND u.deleted_at IS NULL AND NOT COALESCE(u.is_blocked,false)`;
