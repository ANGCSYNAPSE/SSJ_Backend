/**
 * The roles an account can have, as listed in the `roles` table (migration 080). There are two:
 *
 *   devotee  everyone on the website (a Devotee in full once the registration fee is paid: see services/standing.service.js).
 *            Someone who joins, pays, volunteers, registers as an artist or a temple, or holds a
 *            post in a team is still a devotee: those things are kept in their own tables, not as another role.
 *   admin    the team, who use the admin panel only. What each admin may do is set by their admin role (admin_roles).
 */
export const ROLES = Object.freeze({ DEVOTEE: "devotee", ADMIN: "admin" });
export const ROLE_KEYS = Object.values(ROLES);

/** Names an account's role had before. An older admin panel may still send one; it means a devotee. */
const OLD_NAMES = new Set(["member", "user", "artist", "temple_admin"]);

/** The role this name stands for today; anything else is given back as it came, for the validator to refuse. */
export const roleNamed = (value) => (OLD_NAMES.has(value) ? ROLES.DEVOTEE : value);
