import { createHash } from "node:crypto";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * Five password tries for one account, then a wait until 15 minutes after the first. Kept in the database (migration 081),
 * so it holds across every running copy of the API. It answers the same for an email that has no account, so it never
 * tells anyone which emails do.
 */
const MAX_TRIES = 5;
const WINDOW_MINUTES = 15;

const keyOf = (text) => createHash("sha256").update(String(text).trim().toLowerCase()).digest("hex");

/** Before the database update (no table yet) sign-in carries on without this limit. */
const ifReady = (error) => {
  if (error?.code !== "42P01") throw error;
  return [];
};

/**
 * Counts a try before the password is checked (so many at the same moment cannot slip past) and refuses it when there have
 * been too many. `who` is the email, or "user:<id>" for someone signed in.
 */
export async function takeTry(who) {
  const [row] = await sql(
    `INSERT INTO sign_in_tries AS t (key) VALUES ($1)
     ON CONFLICT (key) DO UPDATE SET
       tries = CASE WHEN t.started_at < NOW() - make_interval(mins => $2) THEN 1 ELSE LEAST(t.tries + 1, 1000) END,
       started_at = CASE WHEN t.started_at < NOW() - make_interval(mins => $2) THEN NOW() ELSE t.started_at END
     RETURNING tries, EXTRACT(EPOCH FROM (started_at + make_interval(mins => $2) - NOW()))::int AS wait`,
    [keyOf(who), WINDOW_MINUTES],
  ).catch(ifReady);
  if (!row || row.tries <= MAX_TRIES) return;
  const minutes = Math.max(1, Math.ceil(Number(row.wait) / 60));
  throw ApiError.tooManyRequests(`Too many wrong passwords. Please wait ${minutes} ${minutes === 1 ? "minute" : "minutes"} and try again, or reset your password.`);
}

/** The password was right (or was reset): the count starts again. Old counts are cleared away too. */
export async function clearTries(who) {
  await sql(`DELETE FROM sign_in_tries WHERE key = $1 OR started_at < NOW() - INTERVAL '1 day'`, [keyOf(who)]).catch(ifReady);
}
