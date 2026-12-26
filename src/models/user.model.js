import { sql } from "../config/database.js";
import { ROLES } from "../config/roles.js";
import { teamName } from "../utils/teamName.js";

/**
 * The columns safe to return to a client — password_hash is deliberately
 * excluded from every projection in this module.
 */
const PUBLIC_COLUMNS = sql`
  id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, created_at
`;

/** Maps a snake_case DB row to the camelCase shape the API exposes. */
export function toUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    mobile: row.mobile,
    role: row.role,
    // Three separate marks: the admin's check, and the person's own proof of email and mobile.
    isVerified: row.is_verified,
    adminVerifiedAt: row.verified_at ?? null,
    emailVerified: Boolean(row.email_verified_at),
    emailVerifiedAt: row.email_verified_at ?? null,
    mobileVerified: Boolean(row.mobile_verified_at),
    mobileVerifiedAt: row.mobile_verified_at ?? null,
    isBlocked: row.is_blocked,
    location: row.location ?? null,
    avatarUrl: row.avatar_url ?? null,
    lastLoginAt: row.last_login_at ?? null,
    createdAt: row.created_at,
  };
}

const toDeletedUser = (r) => ({
  id: r.id,
  fullName: r.full_name,
  email: r.email,
  mobile: r.mobile,
  role: r.role,
  devoteeNo: r.member_no,
  avatarUrl: r.avatar_url,
  location: r.location,
  joinedAt: r.joined_at,
  deletedAt: r.deleted_at,
  deletedBy: r.deleted_by_name,
  referredBy: r.referred_by_name,
});

export const UserModel = {
  async findById(id) {
    const [row] = await sql`
      SELECT id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
      FROM users
      WHERE id = ${id} AND deleted_at IS NULL
    `;
    return toUser(row);
  },

  async findByEmail(email) {
    const [row] = await sql`
      SELECT id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
      FROM users
      WHERE email = ${email} AND deleted_at IS NULL
    `;
    return toUser(row);
  },

  /** Includes the hash — only for the login path, never returned to a client. */
  async findByEmailWithPassword(email) {
    const [row] = await sql`
      SELECT id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at,
             password_hash
      FROM users
      WHERE email = ${email} AND deleted_at IS NULL
    `;
    if (!row) return null;
    return { ...toUser(row), passwordHash: row.password_hash };
  },

  async findByMobile(mobile) {
    const [row] = await sql`
      SELECT id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
      FROM users
      WHERE mobile = ${mobile} AND deleted_at IS NULL
    `;
    return toUser(row);
  },

  async create({
    fullName,
    email,
    mobile,
    passwordHash,
    role = ROLES.DEVOTEE,
    location = null,
    avatarUrl = null,
    isVerified = false,
    isBlocked = false,
  }) {
    const [row] = await sql`
      INSERT INTO users (full_name, email, mobile, password_hash, role, location, avatar_url, is_verified, is_blocked)
      VALUES (${fullName}, ${email}, ${mobile}, ${passwordHash}, ${role}, ${location}, ${avatarUrl}, ${isVerified}, ${isBlocked})
      RETURNING id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
    `;
    return toUser(row);
  },

  /** Admin profile edit. Only the keys present in `patch` are written. */
  async update(id, patch) {
    const columns = {
      fullName: "full_name",
      email: "email",
      mobile: "mobile",
      location: "location",
      avatarUrl: "avatar_url",
      role: "role",
      isVerified: "is_verified",
      isBlocked: "is_blocked",
    };
    const entries = Object.entries(patch).filter(([key, value]) => key in columns && value !== undefined);
    if (entries.length === 0) return this.findById(id);

    const setSql = entries.map(([key], i) => `${columns[key]} = $${i + 1}`).join(", ");
    const values = entries.map(([, value]) => value);
    const rows = await sql(
      `UPDATE users SET ${setSql} WHERE id = $${values.length + 1} AND deleted_at IS NULL
       RETURNING id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, last_login_at, created_at`,
      [...values, id],
    );
    return toUser(rows[0]);
  },

  /**
   * Deletes an account: the person moves to deleted_users (without their password) and leaves users, which takes their
   * team posts, sign-ins and the like with it. Payments and points records stay. The people they referred move up to
   * their own referrer. See migration 078 (archive_user).
   */
  async softDelete(id, deletedBy = null) {
    const [row] = await sql`SELECT archive_user(${id}::uuid, ${deletedBy}::uuid) AS done`;
    return Boolean(row?.done);
  },

  /** Deletes several accounts the same way, never the one given as `keepId`; returns the ids removed. */
  async softDeleteMany(ids, keepId) {
    const rows = await sql`
      SELECT id FROM users WHERE id = ANY(${ids}::uuid[]) AND id <> ${keepId}
    `;
    const removed = [];
    for (const { id } of rows) if (await this.softDelete(id, keepId)) removed.push(id);
    return removed;
  },

  /** The deleted accounts, newest first, for the admin's "Deleted users" tab. */
  async listDeleted({ q = "", limit = 50, offset = 0 } = {}) {
    const like = `%${q.trim()}%`;
    const rows = await sql`
      SELECT d.id, d.full_name, d.email, d.mobile, d.role, d.member_no, d.joined_at, d.deleted_at,
             d.data ->> 'avatar_url' AS avatar_url, d.data ->> 'location' AS location,
             COALESCE(b.full_name, bd.full_name) AS deleted_by_name,
             COALESCE(r.full_name, rd.full_name) AS referred_by_name,
             COUNT(*) OVER()::int AS total_rows
        FROM deleted_users d
        LEFT JOIN users b ON b.id = d.deleted_by
        LEFT JOIN deleted_users bd ON bd.id = d.deleted_by
        LEFT JOIN users r ON r.id = d.referred_by
        LEFT JOIN deleted_users rd ON rd.id = d.referred_by
       WHERE ${q.trim()} = '' OR d.full_name ILIKE ${like} OR d.email ILIKE ${like} OR d.mobile ILIKE ${like} OR d.member_no ILIKE ${like}
       ORDER BY d.deleted_at DESC
       LIMIT ${Number(limit)} OFFSET ${Number(offset)}
    `;
    return {
      total: rows[0]?.total_rows ?? 0,
      items: rows.map(toDeletedUser),
    };
  },

  /**
   * The deleted people who held a post in a team (President, Secretary...), newest first, each with their posts. See
   * migration 077b (deleted_posts): until it has run there are none to show, and `ready` is false.
   */
  async listDeletedDesignated({ q = "", limit = 50, offset = 0 } = {}) {
    const find = q.trim();
    const like = `%${find}%`;
    try {
      const rows = await sql`
        SELECT d.id, d.full_name, d.email, d.mobile, d.role, d.member_no, d.joined_at, d.deleted_at,
               d.data ->> 'avatar_url' AS avatar_url, d.data ->> 'location' AS location,
               COALESCE(b.full_name, bd.full_name) AS deleted_by_name,
               COALESCE(r.full_name, rd.full_name) AS referred_by_name,
               p.posts, COUNT(*) OVER()::int AS total_rows
          FROM deleted_users d
          JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object(
                     'id', x.id, 'designation', x.designation, 'place', x.place, 'placeType', x.place_type, 'path', x.place_path, 'team', x.team,
                     'status', x.status, 'since', x.since, 'validUntil', x.valid_until, 'fromLog', x.source = 'log'
                   ) ORDER BY x.status = 'approved' DESC, x.since DESC) AS posts,
                   string_agg(concat_ws(' ', x.designation, x.place_path, x.place), ' ') AS words
              FROM deleted_posts x WHERE x.user_id = d.id
          ) p ON p.posts IS NOT NULL
          LEFT JOIN users b ON b.id = d.deleted_by
          LEFT JOIN deleted_users bd ON bd.id = d.deleted_by
          LEFT JOIN users r ON r.id = d.referred_by
          LEFT JOIN deleted_users rd ON rd.id = d.referred_by
         WHERE ${find} = '' OR d.full_name ILIKE ${like} OR d.email ILIKE ${like} OR d.mobile ILIKE ${like} OR d.member_no ILIKE ${like} OR p.words ILIKE ${like}
         ORDER BY d.deleted_at DESC
         LIMIT ${Number(limit)} OFFSET ${Number(offset)}
      `;
      return {
        ready: true,
        total: rows[0]?.total_rows ?? 0,
        items: rows.map((r) => ({
          ...toDeletedUser(r),
          posts: r.posts.map(({ team, placeType, ...post }) => ({ ...post, teamName: team ? teamName(team, placeType) : null })),
        })),
      };
    } catch (error) {
      if (error?.code === "42P01") return { ready: false, total: 0, items: [] };
      throw error;
    }
  },

  /**
   * Sets a new password. Every sign-in made before this second stops working at once, the access tokens and the refresh
   * tokens alike. The second is this server's own, as the tokens' are, so a token made right after it always works.
   */
  async setPassword(id, passwordHash) {
    const now = Math.floor(Date.now() / 1000);
    await sql`UPDATE users SET password_hash = ${passwordHash}, tokens_valid_after = to_timestamp(${now}) WHERE id = ${id}`;
  },

  async touchLastLogin(id) {
    await sql`UPDATE users SET last_login_at = NOW() WHERE id = ${id}`;
  },

  /** Admin user-management list — every non-deleted account. */
  async list() {
    const rows = await sql`
      SELECT id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, last_login_at, created_at,
             member_no, card_code
      FROM users
      WHERE deleted_at IS NULL
      ORDER BY created_at DESC
    `;
    // the membership number and card code: what their membership ID is made from (see membershipIdOf)
    return rows.map((r) => ({ ...toUser(r), memberNo: r.member_no ?? null, cardCode: r.card_code ?? null }));
  },

  async setBlocked(id, isBlocked) {
    const [row] = await sql`
      UPDATE users SET is_blocked = ${isBlocked}
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
    `;
    return toUser(row);
  },

  async setRole(id, role) {
    const [row] = await sql`
      UPDATE users SET role = ${role}
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING id, full_name, email, mobile, role, is_verified, verified_at, email_verified_at, mobile_verified_at, is_blocked, location, avatar_url, created_at
    `;
    return toUser(row);
  },
};
