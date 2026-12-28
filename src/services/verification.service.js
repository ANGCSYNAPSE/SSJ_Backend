import { sql } from "../config/database.js";
import { NotificationModel } from "../models/notification.model.js";

/**
 * Verifies or un-verifies accounts and tells each person whose status actually changed.
 * Returns the ids that changed (an account already in the requested state is left alone and not notified).
 */
export async function setVerified(userIds, verified, adminId) {
  const rows = await sql(
    `UPDATE users
        SET is_verified = $2::boolean,
            verified_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
            verified_by = CASE WHEN $2::boolean THEN $3::uuid ELSE NULL END
      WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND role <> 'admin' AND is_verified <> $2::boolean
      RETURNING id`,
    [userIds, verified, adminId ?? null],
  );
  const changed = rows.map((row) => row.id);
  await Promise.all(
    changed.map((id) =>
      NotificationModel.notify(
        id,
        verified
          ? {
              kind: "success",
              category: "registration",
              title: "Your account is verified",
              message: "Our team has checked your details and verified your Shyam Jagat Foundation account. Thank you for being part of the community.",
              link: "/profile",
            }
          : {
              kind: "warning",
              category: "registration",
              title: "Verification removed",
              message: "Your account is no longer marked verified. Please check your details in your profile; our team may reach out.",
              link: "/profile",
            },
      ),
    ),
  );
  return changed;
}

/**
 * Who needs the admin's check: only people who applied for something more than a devotee account, a role (artist, temple,
 * mandal ...) through "Upgrade profile", or a place in the team through "Join Team" (not one declined or cancelled). An
 * ordinary devotee is never listed. `u` is the users row.
 */
export const APPLIED = `(EXISTS (SELECT 1 FROM all_registrations r WHERE r.user_id = u.id)
  OR EXISTS (SELECT 1 FROM member_upgrades mu WHERE mu.user_id = u.id AND mu.status NOT IN ('rejected', 'cancelled')))`;

const ROLE_FORMS = `SELECT COUNT(*) FROM all_registrations r JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL WHERE r.status = 'pending'`;
const TEAM_REQUESTS = `SELECT COUNT(*) FROM member_upgrades mu JOIN users u ON u.id = mu.user_id AND u.deleted_at IS NULL WHERE mu.status IN ('requested', 'pending_approval')`;
const CUSTOM_ROLES = `SELECT COUNT(*) FROM custom_role_requests c JOIN users u ON u.id = c.user_id AND u.deleted_at IS NULL WHERE c.status = 'pending'`;

/**
 * What waits on the Verification page: role forms from "Upgrade profile", custom roles, and Join Team requests (new, or paid
 * and waiting for approval). Accounts themselves need no checking. Before migration 082 there are no custom roles yet.
 */
export async function waitingRequests() {
  try {
    const [row] = await sql(`SELECT ((${ROLE_FORMS}) + (${TEAM_REQUESTS}) + (${CUSTOM_ROLES}))::int AS n`);
    return row?.n ?? 0;
  } catch (error) {
    if (error?.code !== "42P01") throw error;
    const [row] = await sql(`SELECT ((${ROLE_FORMS}) + (${TEAM_REQUESTS}))::int AS n`);
    return row?.n ?? 0;
  }
}
