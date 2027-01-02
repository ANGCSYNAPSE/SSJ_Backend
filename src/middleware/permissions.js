import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { ROLES } from "../config/roles.js";

/**
 * Admin roles and permissions (migration 064). An admin without a role is a full ("super") admin, as every admin was before
 * roles existed. An admin with a role may do only what its permissions allow. Every /admin route is checked here, in one
 * place, by its method and path, so no admin route can be added and forget to be checked: one this table does not know is
 * open to super admins only.
 */

/** Every permission, with what it allows (the admin's Roles page shows these). */
export const PERMISSIONS = [
  { key: "users.manage", group: "People", label: "Manage user accounts (create, edit, block)" },
  { key: "registrations.review", group: "People", label: "Review registrations, volunteers, verification and enquiries" },
  { key: "events.manage", group: "Events & seva", label: "Create, edit, announce and cancel events" },
  { key: "events.registrations", group: "Events & seva", label: "Approve event registrations, mark attendance, moderate reviews, issue event certificates" },
  { key: "seva.manage", group: "Events & seva", label: "Create and edit seva activities" },
  { key: "seva.verify", group: "Events & seva", label: "Verify seva (gives points and certificates)" },
  { key: "teams.structure", group: "Teams", label: "Edit bodies, designations, membership categories and team rules" },
  { key: "teams.approve", group: "Teams", label: "Approve applications, register people, offer and approve designation changes" },
  { key: "payments.record", group: "Money", label: "Record payments, give discounts and waivers" },
  { key: "payments.refund", group: "Money", label: "Refund payments" },
  { key: "donations.manage", group: "Money", label: "Manage seva donations and seva cards" },
  { key: "certificates.issue", group: "Certificates", label: "Issue, approve and reissue certificates" },
  { key: "certificates.revoke", group: "Certificates", label: "Revoke certificates" },
  { key: "certificates.design", group: "Certificates", label: "Edit certificate types, templates and languages" },
  { key: "referrals.manage", group: "Rewards", label: "Change referral rules and milestones, adjust and reverse points" },
  { key: "notifications.send", group: "Messages", label: "Send notifications and announcements" },
  { key: "content.manage", group: "Website", label: "Edit the website: blog, gallery, ads, initiatives, listings" },
  { key: "settings.manage", group: "Website", label: "Change site settings (fee, payments, contact details)" },
];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

const READ = new Set(["GET", "HEAD", "OPTIONS"]);
const ANY_STAFF = null;
const SUPER = { super: true };
const need = (...keys) => ({ any: keys });
const of = (prefix) => PERMISSION_KEYS.filter((k) => k.startsWith(prefix));

/**
 * What an admin request needs, from its method, its path under /admin (e.g. "/teams/changes/12/approve") and its body.
 * Returns ANY_STAFF (null), SUPER, or { any: [...] } (one of these permissions).
 */
export function permissionFor(method, path, body = {}) {
  const read = READ.has(method);
  // routes are matched whatever their capitals ("/users/1/ROLE" reaches "/users/1/role"), so this must be too
  const p = path.toLowerCase().replace(/\/+$/, "") || "/";
  const area = p.split("/")[1] ?? "";

  switch (area) {
    case "dashboard":
    case "activity":
      return ANY_STAFF;

    case "roles":
      return read ? ANY_STAFF : SUPER;

    case "users":
      // several screens choose people from the user list
      if (read) return need("users.manage", "teams.approve", "certificates.issue", "notifications.send", "referrals.manage");
      // making someone an admin (or changing an admin's role) is for super admins only. Editing, blocking or deleting an
      // admin's account is too: that depends on whose account it is, so users.routes.js checks it.
      if (/^\/users\/[^/]+\/role$/.test(p) || (method === "POST" && body?.role === ROLES.ADMIN)) return SUPER;
      return need("users.manage");

    case "registrations":
    case "verification":
    case "volunteers":
    case "contact":
    case "artist-enquiries":
      return need("registrations.review");

    case "notifications":
      return need("notifications.send");

    case "referrals":
      return need("referrals.manage");

    case "rewards":
      // the points wallet: reports for whoever handles rewards or payments; its settings with the referral rules; giving
      // points back with refunds
      if (read) return need("referrals.manage", "payments.record", "payments.refund");
      if (/^\/rewards\/restore$/.test(p)) return need("payments.refund");
      return need("referrals.manage");

    case "upgrades":
      // member upgrades: seen by whoever approves people or handles money; the levels and prices with the team structure;
      // recording an offline fee with payments; approving and declining (which gives the money and points back) by approvers
      if (read) return need("teams.approve", "teams.structure", "payments.record", "payments.refund");
      if (/^\/upgrades\/levels$/.test(p)) return need("teams.structure");
      if (/\/record-payment$/.test(p)) return need("payments.record");
      return need("teams.approve");

    case "teams":
      // the bodies and designations are read by the messages page too
      if (read) return need(...of("teams."), "payments.record", "payments.refund", "notifications.send");
      if (/^\/teams\/(rules|bodies|plans|designations)(\/|$)/.test(p)) return need("teams.structure");
      if (/^\/teams\/payments\/[^/]+\/refund$/.test(p)) return need("payments.refund");
      if (/^\/teams\/payments$/.test(p) || /\/discount$/.test(p) || /^\/teams\/changes\/[^/]+\/waive$/.test(p)) return need("payments.record");
      return need("teams.approve");

    case "certificates":
      if (read) return need(...of("certificates."));
      if (/^\/certificates\/(types|templates|languages)(\/|$)/.test(p)) return need("certificates.design");
      if (/\/revoke$/.test(p)) return need("certificates.revoke");
      return need("certificates.issue");

    case "seva-activities":
      if (read) return need(...of("seva."));
      if (/^\/seva-activities\/verify$/.test(p) || /\/participations\/[^/]+\/(reject|undo)$/.test(p)) return need("seva.verify");
      return need("seva.manage");

    case "payments":
      if (read) return need("payments.record", "payments.refund");
      if (/refund/.test(p)) return need("payments.refund");
      if (/^\/payments\/settings$/.test(p)) return need("settings.manage");
      return need("payments.record");

    case "donations":
    case "donation-content":
      return need("donations.manage");

    case "settings":
      // other screens read the settings (the fee, contact details)
      return read ? ANY_STAFF : need("settings.manage");

    case "events":
      if (read) return need(...of("events."), "certificates.issue", "notifications.send");
      if (/^\/events\/certificates\/[^/]+\/revoke$/.test(p)) return need("certificates.revoke");
      if (/^\/events\/[^/]+\/(registrations|reviews|certificates|volunteers)(\/|$)/.test(p)) return need("events.registrations");
      return need("events.manage");

    case "gallery":
    case "ads":
    case "blog-posts":
    case "blog-categories":
    case "communities":
    case "initiatives":
    case "organisations":
    case "products":
    case "state-chapters":
    case "team-members":
    case "team-profiles":
      return need("content.manage");

    default:
      // a route this table does not know yet: super admins only, until someone decides who may use it
      return SUPER;
  }
}

/**
 * What an admin may do: { superAdmin, role, permissions }. Before migration 064 every admin is a super admin, as before.
 */
export async function accessOf(userId) {
  try {
    const [row] = await sql(
      `SELECT u.admin_role_id, r.key, r.name, r.permissions FROM users u LEFT JOIN admin_roles r ON r.id = u.admin_role_id WHERE u.id = $1`,
      [userId],
    );
    if (!row?.admin_role_id) return { superAdmin: true, role: null, permissions: PERMISSION_KEYS };
    const permissions = (Array.isArray(row.permissions) ? row.permissions : []).filter((k) => PERMISSION_KEYS.includes(k));
    return { superAdmin: false, role: { id: row.admin_role_id, key: row.key, name: row.name }, permissions };
  } catch (error) {
    if (error?.code === "42703" || error?.code === "42P01") return { superAdmin: true, role: null, permissions: PERMISSION_KEYS };
    throw error;
  }
}

/** Whether `access` satisfies what `permissionFor` asked. */
export function allows(access, required) {
  if (access.superAdmin || required === ANY_STAFF) return true;
  if (required.super) return false;
  return required.any.some((k) => access.permissions.includes(k));
}

/** Runs after requireAdmin on the /admin router: checks every admin request against the admin's role. */
export async function enforcePermissions(req, _res, next) {
  try {
    const access = await accessOf(req.user.id);
    req.adminAccess = access;
    const required = permissionFor(req.method, req.path, req.body);
    if (allows(access, required)) return next();
    return next(ApiError.forbidden(required.super ? "Only a full admin can do this." : "Your admin role does not allow this. Ask a full admin for access."));
  } catch (error) {
    return next(error);
  }
}
