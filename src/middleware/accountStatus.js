import { sql } from "../config/database.js";

/**
 * Whether an account may still use its sign-in. A sign-in token lasts a day, so without this check a deleted
 * or blocked person could keep using the site until it ran out. Each answer is kept for a few seconds per
 * running copy of the API, so a page that makes several calls at once costs one database read.
 */
const TTL_MS = 10_000;
const cache = new Map();

/**
 * @returns {Promise<{ role: string, validAfter: number | null } | null>} the current role and, after "sign out everywhere",
 *   the moment (ms) before which sign-ins no longer work; null when the account is deleted or blocked
 */
export async function activeAccount(userId) {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.account;
  const [row] = await sql`
    SELECT role, to_jsonb(users) ->> 'tokens_valid_after' AS valid_after
      FROM users WHERE id = ${userId} AND deleted_at IS NULL AND is_blocked = FALSE
  `;
  const account = row ? { role: row.role, validAfter: row.valid_after ? Date.parse(row.valid_after) : null } : null;
  if (cache.size > 5000) cache.clear();
  cache.set(userId, { account, at: Date.now() });
  return account;
}

/** Drops the saved answer, so the change is seen on this copy of the API at once. */
export function forgetAccount(userId) {
  cache.delete(userId);
}

/** A sign-in token issued (iat, in seconds) before the account's "sign out everywhere" no longer works. */
export function issuedTooEarly(account, issuedAtSeconds) {
  return Boolean(account?.validAfter && issuedAtSeconds && issuedAtSeconds < Math.floor(account.validAfter / 1000));
}
