import { sql } from "../config/database.js";

/**
 * What the team has changed on the "Give Seva" cards (a seva's name, its words, its suggested amounts). The cards
 * themselves live in the website's code; only the changes are kept here, by seva, in one app_settings row:
 * { "gaushala": { "title": "...", "offerings": [{ "amount": 101, "label": "..." }] } }
 */
const KEY = "seva_catalogue";

export async function getSevaChanges() {
  try {
    const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
    return row?.value ?? {};
  } catch (error) {
    if (error?.code !== "42P01") throw error; // the settings table is not there yet: nothing has been changed
    return {};
  }
}

/** Replaces one seva's changes; with none, that seva goes back to what the website says. Other sevas are untouched. */
export async function saveSevaChange(slug, change, userId) {
  if (Object.keys(change).length === 0) {
    await sql(`UPDATE app_settings SET value = value - $2::text, updated_by = $3, updated_at = NOW() WHERE key = $1`, [KEY, slug, userId ?? null]);
  } else {
    await sql(
      `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, jsonb_build_object($2::text, $3::jsonb), $4, NOW())
       ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [KEY, slug, JSON.stringify(change), userId ?? null],
    );
  }
  return getSevaChanges();
}
