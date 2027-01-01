import bcrypt from "bcryptjs";
import { ensurePlaced, readLevels } from "./upgrades.service.js";
import { randomBytes } from "node:crypto";
import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { teamName } from "../utils/teamName.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { isVolunteerOnly } from "./access.service.js";
import { redeem as redeemReferral, welcomeToNetwork } from "./referrals.service.js";
import { normaliseCode } from "../models/referral.model.js";
import { advanceChange, rebuildAllocations } from "./teamPayments.service.js";
import { syncTeamCertificates } from "./certificates.service.js";

/** Keeps the payment ledger and the team certificates in step; never stops the action that changed them. */
const reallocate = (userId) =>
  Promise.all([rebuildAllocations(userId).catch((error) => console.error("[allocations]", error.message)), syncTeamCertificates(userId)]);

/**
 * Teams and membership (migration 060). Three teams, each a tree of bodies; people hold a designation in a body, and one
 * membership category of their own. What someone owes is always worked out here:
 *
 *   owed = the dearest membership category they hold or ask for
 *        + the fees of every designation they hold or have asked for (not complimentary ones)
 *        − every verified payment they have made (the joining fee included)
 *
 * so a payment is never counted twice and nobody pays again for what they paid before.
 */

export const TEAMS = ["management", "national", "international", "patrons"];
export const TEAM_NAMES = { management: "Management Team", national: "National Team", international: "International Team", patrons: "Patrons & Advisory Board" };
export const LIVE = ["pending_payment", "pending_approval", "approved"];
export const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";
export const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";

const RULES_KEY = "team_rules";
export const DEFAULT_RULES = {
  volunteerExempt: true,
  volunteerMayHoldPaid: false,
  exemptPlans: ["sadasya"],
  bodyTypes: ["Country", "State", "Union Territory", "Division/Region", "District", "Tehsil", "Block", "City", "Town", "Village", "Ward", "Sector", "Society", "Locality", "Department", "Leadership", "Other"],
};

const entity = (row) => rowToEntity(row);

export async function readRules() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [RULES_KEY]).catch(() => []);
  const v = row?.value ?? {};
  return {
    volunteerExempt: typeof v.volunteerExempt === "boolean" ? v.volunteerExempt : DEFAULT_RULES.volunteerExempt,
    volunteerMayHoldPaid: typeof v.volunteerMayHoldPaid === "boolean" ? v.volunteerMayHoldPaid : DEFAULT_RULES.volunteerMayHoldPaid,
    exemptPlans: Array.isArray(v.exemptPlans) ? v.exemptPlans : DEFAULT_RULES.exemptPlans,
    bodyTypes: Array.isArray(v.bodyTypes) && v.bodyTypes.length ? v.bodyTypes : DEFAULT_RULES.bodyTypes,
  };
}

export async function saveRules(rules, adminId) {
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [RULES_KEY, JSON.stringify(rules), adminId],
  );
  await audit(adminId, "team.rules", "team", null, rules);
  return readRules();
}

export async function audit(actorId, action, entityName, entityId, detail = {}) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5::jsonb)`, [
    actorId ?? null,
    action,
    entityName,
    entityId ?? null,
    JSON.stringify(detail),
  ]).catch((error) => {
    if (!missingSchema(error)) console.error("[audit]", error.message);
  });
}

export const historyEntry = (by, action, extra = {}) => JSON.stringify([{ at: new Date().toISOString(), by, action, ...extra }]);

/* ───────── Bodies ───────── */

/** Every body (the trees are small enough to send whole), with how many published members sit directly in each. */
export async function listBodies({ includeInactive = false } = {}) {
  const rows = await sql(
    `SELECT b.*, COALESCE(c.n, 0)::int AS members
       FROM org_bodies b
       LEFT JOIN (SELECT body_id, COUNT(*) AS n FROM team_appointments a JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL
                   WHERE a.status = 'approved' AND a.is_public GROUP BY body_id) c ON c.body_id = b.id
      ${includeInactive ? "" : "WHERE b.is_active"}
      ORDER BY b.sort_order, b.name`,
  );
  return rows.map(entity);
}

/** "India / Rajasthan / Jaipur" for any body, from the whole list. */
export function pathOf(bodies, id) {
  const byId = new Map(bodies.map((b) => [b.id, b]));
  const out = [];
  let b = byId.get(id);
  while (b && out.length < 50) {
    out.unshift(b);
    b = b.parentId ? byId.get(b.parentId) : null;
  }
  return out;
}

export async function findBody(id) {
  const [row] = await sql(`SELECT * FROM org_bodies WHERE id = $1`, [id]);
  return entity(row);
}

export async function createBody({ parentId, name, type, description, sortOrder = 0 }, adminId) {
  const parent = await findBody(parentId);
  if (!parent) throw ApiError.badRequest("Choose the body this one comes under.");
  const [row] = await sql(
    `INSERT INTO org_bodies (team, parent_id, name, type, description, sort_order) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [parent.team, parent.id, name, type, description ?? null, sortOrder],
  ).catch(duplicateName);
  await audit(adminId, "team.body.create", "org_body", row.id, { name, parent: parent.name });
  return entity(row);
}

const duplicateName = (error) => {
  if (error?.code === "23505") throw ApiError.conflict("A body with this name is already there.");
  throw error;
};

/** Edits a body; moving it is allowed only within its own team and never under itself. */
export async function updateBody(id, patch, adminId) {
  const current = await findBody(id);
  if (!current) throw ApiError.notFound("Body not found.");
  if (patch.parentId !== undefined && patch.parentId !== current.parentId) {
    if (!current.parentId) throw ApiError.badRequest("A team's top body cannot be moved.");
    const parent = await findBody(patch.parentId);
    if (!parent || parent.team !== current.team) throw ApiError.badRequest("A body can only move within its own team.");
    const [inside] = await sql(
      `WITH RECURSIVE sub(id) AS (SELECT $1::uuid UNION ALL SELECT b.id FROM org_bodies b JOIN sub ON b.parent_id = sub.id)
       SELECT 1 FROM sub WHERE id = $2 LIMIT 1`,
      [id, patch.parentId],
    );
    if (inside) throw ApiError.badRequest("A body cannot be moved under itself or one of its own bodies.");
  }
  if (patch.isActive === false && !current.parentId) throw ApiError.badRequest("A team's top body cannot be switched off.");
  const next = { ...current, ...patch };
  const [row] = await sql(
    `UPDATE org_bodies SET parent_id = $2, name = $3, type = $4, description = $5, sort_order = $6, is_active = $7 WHERE id = $1 RETURNING *`,
    [id, next.parentId, next.name, next.type, next.description ?? null, next.sortOrder, next.isActive],
  ).catch(duplicateName);
  await audit(adminId, "team.body.update", "org_body", id, { fields: Object.keys(patch) });
  return entity(row);
}

/** Only an empty body can be deleted: no bodies under it, and nobody (now or ever) appointed to it. */
export async function deleteBody(id, adminId) {
  const current = await findBody(id);
  if (!current) throw ApiError.notFound("Body not found.");
  if (!current.parentId) throw ApiError.badRequest("A team's top body cannot be deleted.");
  const [{ kids, people }] = await sql(
    `SELECT (SELECT COUNT(*) FROM org_bodies WHERE parent_id = $1)::int AS kids, (SELECT COUNT(*) FROM team_appointments WHERE body_id = $1)::int AS people`,
    [id],
  );
  if (kids) throw ApiError.conflict(`${kids} bodies come under this one. Move or delete them first.`);
  if (people) throw ApiError.conflict("People have applied to or served in this body, so it is kept. Switch it off instead.");
  await sql(`DELETE FROM org_bodies WHERE id = $1`, [id]);
  await audit(adminId, "team.body.delete", "org_body", id, { name: current.name });
}

/* ───────── Membership categories ───────── */

export async function listPlans({ includeInactive = false } = {}) {
  const rows = await sql(`SELECT * FROM membership_plans ${includeInactive ? "" : "WHERE is_active"} ORDER BY sort_order, fee`);
  return rows.map(entity);
}

export async function savePlan(id, input, adminId) {
  const values = [input.name, input.fee, input.description ?? null, JSON.stringify(input.benefits ?? []), input.eligibility ?? null, input.sortOrder ?? 0, input.isActive ?? true];
  const [row] = id
    ? await sql(
        `UPDATE membership_plans SET name = $1, fee = $2, description = $3, benefits = $4::jsonb, eligibility = $5, sort_order = $6, is_active = $7 WHERE id = $8 RETURNING *`,
        [...values, id],
      )
    : await sql(
        `INSERT INTO membership_plans (name, fee, description, benefits, eligibility, sort_order, is_active, slug)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8) RETURNING *`,
        [...values, slugify(input.name)],
      ).catch((error) => {
        if (error?.code === "23505") throw ApiError.conflict("A membership category with this name already exists.");
        throw error;
      });
  if (!row) throw ApiError.notFound("Membership category not found.");
  await audit(adminId, id ? "team.plan.update" : "team.plan.create", "membership_plan", row.id, { name: input.name, fee: input.fee });
  return entity(row);
}

/** A category in use is switched off, never deleted. */
export async function deletePlan(id, adminId) {
  const [{ used }] = await sql(
    `SELECT ((SELECT COUNT(*) FROM team_appointments WHERE plan_id = $1) + (SELECT COUNT(*) FROM users WHERE membership_plan_id = $1))::int AS used`,
    [id],
  );
  if (used) {
    await sql(`UPDATE membership_plans SET is_active = FALSE WHERE id = $1`, [id]);
    await audit(adminId, "team.plan.deactivate", "membership_plan", id);
    return { deleted: false };
  }
  await sql(`DELETE FROM membership_plans WHERE id = $1`, [id]);
  await audit(adminId, "team.plan.delete", "membership_plan", id);
  return { deleted: true };
}

const slugify = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30) + `-${randomBytes(2).toString("hex")}`;

/* ───────── Designations ───────── */

export async function listDesignations({ includeInactive = false } = {}) {
  const rows = await sql(
    `SELECT d.*, r.name AS reports_to_name,
            (SELECT COUNT(*) FROM team_appointments a WHERE a.designation_id = d.id AND a.status = 'approved')::int AS holders
       FROM designations d LEFT JOIN designations r ON r.id = d.reports_to
      ${includeInactive ? "" : "WHERE d.is_active"}
      ORDER BY d.rank, d.name`,
  );
  return rows.map(entity);
}

export async function saveDesignation(id, input, adminId) {
  if (id && input.reportsTo === id) throw ApiError.badRequest("A designation cannot report to itself.");
  const values = [
    input.name,
    JSON.stringify(input.teams),
    JSON.stringify(input.bodyTypes ?? []),
    input.fee,
    input.requiresApproval,
    input.vacancies ?? null,
    JSON.stringify(input.eligiblePlans ?? []),
    input.responsibilities ?? null,
    JSON.stringify(input.benefits ?? []),
    input.validityMonths ?? null,
    input.rank,
    input.reportsTo ?? null,
    JSON.stringify(input.requiredDocuments ?? []),
    input.certificateEligible,
    input.isActive,
  ];
  const cols = `name = $1, teams = $2::jsonb, body_types = $3::jsonb, fee = $4, requires_approval = $5, vacancies = $6, eligible_plans = $7::jsonb,
                responsibilities = $8, benefits = $9::jsonb, validity_months = $10, rank = $11, reports_to = $12, required_documents = $13::jsonb,
                certificate_eligible = $14, is_active = $15`;
  const conflict = (error) => {
    if (error?.code === "23505") throw ApiError.conflict("A designation with this name already exists.");
    throw error;
  };
  const [row] = id
    ? await sql(`UPDATE designations SET ${cols} WHERE id = $16 RETURNING *`, [...values, id]).catch(conflict)
    : await sql(
        `INSERT INTO designations (name, teams, body_types, fee, requires_approval, vacancies, eligible_plans, responsibilities, benefits,
                                   validity_months, rank, reports_to, required_documents, certificate_eligible, is_active)
         VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14, $15) RETURNING *`,
        values,
      ).catch(conflict);
  if (!row) throw ApiError.notFound("Designation not found.");
  await audit(adminId, id ? "team.designation.update" : "team.designation.create", "designation", row.id, { name: input.name, fee: input.fee });
  return entity(row);
}

export async function deleteDesignation(id, adminId) {
  const [{ used }] = await sql(`SELECT COUNT(*)::int AS used FROM team_appointments WHERE designation_id = $1`, [id]);
  if (used) {
    await sql(`UPDATE designations SET is_active = FALSE WHERE id = $1`, [id]);
    await audit(adminId, "team.designation.deactivate", "designation", id);
    return { deleted: false };
  }
  await sql(`UPDATE designations SET reports_to = NULL WHERE reports_to = $1`, [id]);
  await sql(`DELETE FROM designations WHERE id = $1`, [id]);
  await audit(adminId, "team.designation.delete", "designation", id);
  return { deleted: true };
}

/**
 * Every designation of a body's team and kind, with its places: how many it has (`vacancies`, null = no limit), how many are
 * taken (held or asked for), whether it is full, and who holds it now (approved only: name and photo, a few at most). Never a
 * list written into the website.
 */
export async function designationSeats(bodyId) {
  const body = await findBody(bodyId);
  if (!body || !body.isActive) throw ApiError.notFound("This body was not found.");
  const rows = await sql(
    `SELECT d.*, (SELECT COUNT(*) FROM team_appointments a WHERE a.designation_id = d.id AND a.body_id = $1 AND a.status = ANY($4::text[]))::int AS taken
       FROM designations d
      WHERE d.is_active AND d.teams ? $2 AND (jsonb_array_length(d.body_types) = 0 OR d.body_types ? $3)
      ORDER BY d.rank, d.name`,
    [body.id, body.team, body.type, LIVE],
  );
  const holders = await sql(
    `SELECT a.designation_id, u.id, u.full_name, u.avatar_url
       FROM team_appointments a JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL
      WHERE a.body_id = $1 AND a.status = 'approved'
      ORDER BY a.created_at`,
    [body.id],
  );
  const byDesignation = new Map();
  for (const h of holders) {
    const list = byDesignation.get(h.designation_id) ?? [];
    if (list.length < 12) list.push({ id: h.id, name: h.full_name, photoUrl: h.avatar_url ?? null });
    byDesignation.set(h.designation_id, list);
  }
  return rows.map(entity).map((d) => {
    const seatsLeft = d.vacancies == null ? null : Math.max(0, d.vacancies - d.taken);
    return { ...d, seatsLeft, full: seatsLeft === 0, holders: byDesignation.get(d.id) ?? [] };
  });
}

/** The designations someone may apply for in a body: those of {@link designationSeats} with a place left. */
export async function availableDesignations(bodyId) {
  return (await designationSeats(bodyId)).filter((d) => !d.full);
}

/* ───────── What someone owes ───────── */

async function isVolunteer(userId) {
  const [row] = await sql(`SELECT 1 FROM volunteers WHERE user_id = $1 AND status NOT IN ('rejected', 'blocked') LIMIT 1`, [userId]).catch(() => []);
  return Boolean(row);
}

/**
 * Every verified payment a person has made, net of refunds: the joining fee, and team payments (recorded by the team or paid
 * online).
 */
export async function paidBy(userId) {
  const joining = `COALESCE((SELECT SUM(COALESCE(p.net_amount_in_rupees, p.amount_in_rupees)) FROM registration_payments p WHERE p.user_id = $1 AND p.status = 'paid'), 0)::int AS joining`;
  const [row] = await sql(
    `SELECT ${joining},
            COALESCE((SELECT SUM(r.amount - r.refunded_amount) FROM payment_records r WHERE r.user_id = $1 AND r.status IN ('verified', 'refunded')), 0)::int AS recorded`,
    [userId],
  ).catch((error) => {
    // before migration 061: no refunds yet
    if (!missingSchema(error)) throw error;
    return sql(`SELECT ${joining}, COALESCE((SELECT SUM(r.amount) FROM payment_records r WHERE r.user_id = $1 AND r.status = 'verified'), 0)::int AS recorded`, [userId]);
  });
  return { joining: row.joining, recorded: row.recorded, total: row.joining + row.recorded };
}

/**
 * The breakdown for holding `designation` in a body with membership `plan` (either may be null), for `userId` (null = a
 * visitor: nothing paid yet). `excludeId` leaves out one application (when re-working an existing one).
 */
export async function quote({ userId, designation, plan, excludeId = null }) {
  const rules = await readRules();
  const volunteer = userId ? await isVolunteer(userId) : false;
  const exempt = (p) => volunteer && rules.volunteerExempt && p && rules.exemptPlans.includes(p.slug);
  const planFee = plan ? (exempt(plan) ? 0 : plan.fee) : 0;

  let heldPlanFee = 0;
  let otherDesignations = 0;
  let paid = { joining: 0, recorded: 0, total: 0 };
  if (userId) {
    const heldQuery = (fee) =>
      sql(
        `SELECT GREATEST(
                  COALESCE((SELECT p.fee FROM users u JOIN membership_plans p ON p.id = u.membership_plan_id WHERE u.id = $1), 0),
                  COALESCE((SELECT MAX(a.plan_fee) FROM team_appointments a WHERE a.user_id = $1 AND a.status = ANY($2::text[]) AND NOT a.complimentary AND a.id IS DISTINCT FROM $3::uuid), 0)
                )::int AS plan_fee,
                COALESCE((SELECT SUM(${fee}) FROM team_appointments a WHERE a.user_id = $1 AND a.status = ANY($2::text[]) AND NOT a.complimentary AND a.id IS DISTINCT FROM $3::uuid), 0)::int AS designations`,
        [userId, LIVE, excludeId],
      );
    // a discount the team gave comes off its designation (migration 061)
    const [held] = await heldQuery("GREATEST(a.designation_fee - a.discount, 0)").catch((error) => {
      if (!missingSchema(error)) throw error;
      return heldQuery("a.designation_fee");
    });
    heldPlanFee = held.plan_fee;
    otherDesignations = held.designations;
    paid = await paidBy(userId);
  }
  const designationFee = designation?.fee ?? 0;
  // a category replaces the one held; designations add up
  const membership = Math.max(heldPlanFee, planFee);
  const total = membership + otherDesignations + designationFee;
  const due = Math.max(0, total - paid.total);
  return {
    lines: [
      { key: "membership", label: plan ? `Membership: ${plan.name}` : "Membership", amount: membership, note: exempt(plan) ? "Volunteers are exempt" : null },
      { key: "designation", label: designation ? `Designation: ${designation.name}` : "Designation", amount: designationFee },
      ...(otherDesignations ? [{ key: "held", label: "Designations already held or applied for", amount: otherDesignations }] : []),
      ...(paid.total ? [{ key: "paid", label: "Already paid (verified)", amount: -paid.total }] : []),
    ],
    planFee,
    designationFee,
    total,
    paid: paid.total,
    credit: Math.min(paid.total, total),
    due,
    // paid more than everything costs (after a move to a cheaper designation, say): kept on the account
    spare: Math.max(0, paid.total - total),
    volunteer,
  };
}

export async function findDesignation(id) {
  const [row] = await sql(`SELECT * FROM designations WHERE id = $1`, [id]);
  return entity(row);
}
export async function findPlan(id) {
  if (!id) return null;
  const [row] = await sql(`SELECT * FROM membership_plans WHERE id = $1`, [id]);
  return entity(row);
}

/** Checks a choice of body, designation and category, and gives back the three. */
async function checkChoice({ bodyId, designationId, planId }, { admin = false } = {}) {
  const body = await findBody(bodyId);
  if (!body || (!admin && !body.isActive)) throw ApiError.badRequest("Choose a body.");
  const designation = await findDesignation(designationId);
  if (!designation || (!admin && !designation.isActive)) throw ApiError.badRequest("Choose a designation.");
  if (!designation.teams.includes(body.team)) throw ApiError.badRequest(`${designation.name} is not a designation of the ${TEAM_NAMES[body.team]}.`);
  if (designation.bodyTypes.length && !designation.bodyTypes.includes(body.type)) {
    throw ApiError.badRequest(`${designation.name} is for these bodies only: ${designation.bodyTypes.join(", ")}.`);
  }
  if (!admin) {
    const open = await availableDesignations(body.id);
    if (!open.some((d) => d.id === designation.id)) throw ApiError.conflict(`There is no place left for ${designation.name} in ${body.name}.`);
  }
  const plan = await findPlan(planId);
  if (planId && (!plan || (!admin && !plan.isActive))) throw ApiError.badRequest("Choose a membership category.");
  return { body, designation, plan };
}

/* ───────── Applying ───────── */

const APPLIED = {
  pending_payment: (d, due) => ({ kind: "info", title: "Application received", message: `Your application for ${d} is saved. ₹${due.toLocaleString("en-IN")} is to be paid; the team will help you complete it.` }),
  pending_approval: (d) => ({ kind: "info", title: "Application received", message: `Your application for ${d} is with the team for approval.` }),
  approved: (d) => ({ kind: "success", title: "You're on the team", message: `You are now ${d}. Jai Shri Shyam!` }),
};

/** Where an application goes next, given what is still owed. */
const nextStatus = (due, designation, plan) => (due > 0 ? "pending_payment" : designation.requiresApproval || (plan && plan.fee > 0) ? "pending_approval" : "approved");

/** A person applies to join a body with a designation (and, if they like, a membership category). */
export async function apply(userId, input) {
  const { body, designation, plan } = await checkChoice(input);
  const rules = await readRules();

  if (designation.eligiblePlans.length) {
    const [me] = await sql(`SELECT membership_plan_id FROM users WHERE id = $1`, [userId]);
    const holding = plan?.id ?? me?.membership_plan_id;
    if (!holding || !designation.eligiblePlans.includes(holding)) {
      const names = (await listPlans({ includeInactive: true })).filter((p) => designation.eligiblePlans.includes(p.id)).map((p) => p.name);
      throw ApiError.badRequest(`${designation.name} needs one of these memberships: ${names.join(", ")}.`);
    }
  }
  for (const label of designation.requiredDocuments) {
    if (!input.documents?.some((d) => d.label === label && d.url)) throw ApiError.badRequest(`Please upload: ${label}.`);
  }

  const q = await quote({ userId, designation, plan });
  if ((designation.fee > 0 || q.planFee > 0) && (await isVolunteerOnly(userId)) && !rules.volunteerMayHoldPaid) {
    throw ApiError.forbidden("Volunteer accounts can hold free designations only. Pay the membership fee to apply for this one.");
  }

  // a friend's code, if they joined without one (a code changes nothing once they have a referrer)
  const code = normaliseCode(input.referralCode);
  if (code) await redeemReferral(code, userId).catch(() => false);

  const status = nextStatus(q.due, designation, plan);
  const valid = status === "approved" && designation.validityMonths ? `NOW() + make_interval(months => ${Number(designation.validityMonths)})` : "NULL";
  const [row] = await sql(
    `INSERT INTO team_appointments (user_id, body_id, designation_id, plan_id, team, status, plan_fee, designation_fee, credit, amount_due, bio, tags, note, documents, history,
                                    decided_at, valid_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::jsonb, $15::jsonb, CASE WHEN $6 = 'approved' THEN NOW() END, ${valid})
     RETURNING *`,
    [
      userId,
      body.id,
      designation.id,
      plan?.id ?? null,
      body.team,
      status,
      q.planFee,
      designation.fee,
      q.credit,
      q.due,
      input.bio ?? null,
      JSON.stringify(input.tags ?? []),
      input.note ?? null,
      JSON.stringify(input.documents ?? []),
      historyEntry("user", "applied", { status, due: q.due }),
    ],
  ).catch((error) => {
    if (error?.code === "23505") throw ApiError.conflict(`You have already applied for ${designation.name} in ${body.name}.`);
    throw error;
  });
  if (status === "approved" && plan) await sql(`UPDATE users SET membership_plan_id = $2 WHERE id = $1`, [userId, plan.id]);
  const message = APPLIED[status](`${designation.name}, ${body.name}`, q.due);
  await NotificationModel.notify(userId, {
    ...message,
    category: "registration",
    link: "/profile#team",
    dedupeKey: `team-applied:${row.id}`,
    // something to pay: the pop-up offers the breakdown and "Pay now"
    ...(status === "pending_payment" ? { data: { type: "payment_request", appointmentId: row.id, amount: q.due } } : {}),
  }).catch(() => {});
  await reallocate(userId);
  return { appointment: entity(row), quote: q };
}

export async function withdraw(userId, id) {
  const [row] = await sql(
    `UPDATE team_appointments SET status = 'withdrawn', history = history || $3::jsonb
      WHERE id = $1 AND user_id = $2 AND status IN ('pending_payment', 'pending_approval') RETURNING *`,
    [id, userId, historyEntry("user", "withdrew")],
  );
  if (!row) throw ApiError.notFound("There is no open application to withdraw.");
  await reallocate(userId);
  return entity(row);
}

/* ───────── Reading ───────── */

const PERSON = `u.id AS user_id, u.full_name, u.avatar_url`;

/** Published members in a body and everything under it (`scope`: all | direct | a body type), for the public directory. */
export async function membersUnder(bodyId, { scope = "all", q = "", limit = 60, offset = 0 } = {}) {
  const rows = await sql(
    `WITH RECURSIVE sub(id) AS (SELECT $1::uuid UNION ALL SELECT b.id FROM org_bodies b JOIN sub ON b.parent_id = sub.id WHERE b.is_active)
     SELECT a.id, a.body_id, a.bio, a.tags, a.created_at, a.decided_at, ${PERSON}, d.name AS designation, d.rank, b.name AS body_name, b.type AS body_type
       FROM team_appointments a
       JOIN sub ON sub.id = a.body_id
       JOIN org_bodies b ON b.id = a.body_id
       JOIN designations d ON d.id = a.designation_id
       JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE AND u.role <> 'admin'
      WHERE a.status = 'approved' AND a.is_public AND (a.valid_until IS NULL OR a.valid_until > NOW())
        AND ($2 = 'all' OR ($2 = 'direct' AND a.body_id = $1) OR ($2 NOT IN ('all', 'direct') AND b.type = $2))
        AND ($3 = '' OR (u.full_name || ' ' || d.name || ' ' || b.name || ' ' || a.tags::text) ILIKE '%' || $3 || '%')
      ORDER BY (a.body_id = $1) DESC, d.rank, u.full_name
      LIMIT $4 OFFSET $5`,
    [bodyId, scope, q, limit, offset],
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    name: r.full_name,
    photoUrl: r.avatar_url ?? null,
    designation: r.designation,
    bodyId: r.body_id,
    bodyName: r.body_name,
    bodyType: r.body_type,
    bio: r.bio ?? null,
    tags: r.tags ?? [],
    since: r.decided_at ?? r.created_at,
  }));
}

/**
 * A person's own team: their applications and appointments with what is owed, their payments, and for each appointment the
 * people they work with (same body) and report to (the body above) — names and designations only, never contact details.
 */
export async function myTeam(userId) {
  // a post from a member upgrade that has not been made yet is made now
  await ensurePlaced(userId);
  const rows = await sql(
    `SELECT a.*, d.name AS designation, d.responsibilities, d.benefits AS designation_benefits, d.certificate_eligible, p.name AS plan_name
       FROM team_appointments a JOIN designations d ON d.id = a.designation_id LEFT JOIN membership_plans p ON p.id = a.plan_id
      WHERE a.user_id = $1 ORDER BY a.created_at DESC`,
    [userId],
  );
  const bodies = await listBodies({ includeInactive: true });
  const [me] = await sql(`SELECT u.membership_plan_id, p.name, p.fee, p.benefits FROM users u LEFT JOIN membership_plans p ON p.id = u.membership_plan_id WHERE u.id = $1`, [userId]);
  const payments = await sql(`SELECT id, amount, method, reference, status, received_at, appointment_id FROM payment_records WHERE user_id = $1 ORDER BY received_at DESC`, [userId]);
  const paid = await paidBy(userId);
  const owed = await quote({ userId, designation: null, plan: null });
  // what they paid for member upgrades (online, or cash the team recorded): kept on the upgrade, not in the team fee ledger
  const upgrades = await sql(
    `SELECT id, level_name, designation, amount, payable, points_redeemed, pay_method, offline_reference, paid_at
       FROM member_upgrades WHERE user_id = $1 AND status = 'approved' AND amount > 0`,
    [userId],
  ).catch(() => []);
  const upgradeOf = (u) => ({
    id: u.id,
    levelName: u.level_name,
    fee: Number(u.amount),
    paid: u.paid_at ? Number(u.payable) : 0,
    points: u.paid_at ? Number(u.points_redeemed) : 0,
    method: u.pay_method,
    reference: u.paid_at ? (u.offline_reference ?? null) : null,
    paidAt: u.paid_at ?? null,
    toCollect: !u.paid_at,
  });
  const upgradePaid = upgrades.filter((u) => u.paid_at).reduce((n, u) => n + Number(u.payable), 0);

  const items = [];
  for (const r of rows) {
    const a = entity(r);
    const path = pathOf(bodies, a.bodyId);
    let colleagues = [];
    let reportsTo = [];
    let under = [];
    if (a.status === "approved") {
      const parentId = path.at(-2)?.id ?? null;
      const people = await sql(
        `SELECT a.body_id, ${PERSON}, d.name AS designation, d.rank FROM team_appointments a
           JOIN designations d ON d.id = a.designation_id JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL AND u.role <> 'admin'
          WHERE a.status = 'approved' AND a.is_public AND a.user_id <> $1 AND a.body_id = ANY($2::uuid[])
          ORDER BY d.rank, u.full_name LIMIT 100`,
        [userId, [a.bodyId, parentId].filter(Boolean)],
      );
      const card = (p) => ({ userId: p.user_id, name: p.full_name, photoUrl: p.avatar_url ?? null, designation: p.designation });
      colleagues = people.filter((p) => p.body_id === a.bodyId).map(card);
      reportsTo = people.filter((p) => p.body_id === parentId).slice(0, 10).map(card);
      // the team under them: everyone appointed in the places inside theirs (Shimla's towns, villages ...)
      under = (await membersUnder(a.bodyId, { scope: "all", limit: 60 }))
        .filter((m) => m.userId !== userId && m.bodyId !== a.bodyId)
        .map((m) => ({ userId: m.userId, name: m.name, photoUrl: m.photoUrl, designation: m.designation, place: m.bodyName }));
    }
    items.push({
      id: a.id,
      status: a.status,
      team: a.team,
      teamName: teamName(a.team, path.at(-1)?.type),
      designation: a.designation,
      responsibilities: a.responsibilities ?? null,
      benefits: a.designationBenefits ?? [],
      certificateEligible: a.certificateEligible,
      planName: a.planName ?? null,
      bodyId: a.bodyId,
      path: path.map((b) => ({ id: b.id, name: b.name, type: b.type })),
      planFee: a.planFee,
      designationFee: a.designationFee,
      amountDue: a.amountDue,
      complimentary: a.complimentary,
      isPublic: a.isPublic,
      validUntil: a.validUntil ?? null,
      // a post from a member upgrade: its fee and how it was paid
      upgrade: (() => {
        const id = (Array.isArray(a.history) ? a.history : []).find((h) => h?.upgradeId)?.upgradeId;
        const u = id ? upgrades.find((x) => x.id === id) : null;
        return u ? upgradeOf(u) : null;
      })(),
      createdAt: a.createdAt,
      decidedAt: a.decidedAt ?? null,
      colleagues,
      reportsTo,
      under,
    });
  }
  const [level] = await sql(`SELECT member_level FROM users WHERE id = $1`, [userId]).catch(() => []);
  const levelName = level?.member_level ? ((await readLevels()).find((l) => l.key === level.member_level)?.name ?? level.member_level) : null;
  return {
    membership: me?.membership_plan_id ? { id: me.membership_plan_id, name: me.name, fee: me.fee, benefits: me.benefits ?? [] } : null,
    // the member level from an upgrade (National ... Village member)
    memberLevel: levelName,
    appointments: items,
    payments: payments.map(entity),
    paid: { ...paid, upgrades: upgradePaid, total: Number(paid.total ?? 0) + upgradePaid },
    upgradePayments: upgrades.filter((u) => u.paid_at).map(upgradeOf),
    owed: owed.due,
  };
}

/* ───────── The admin ───────── */

/** Applications and appointments, newest first, with the person's contact (the admin's view only). */
export async function listAppointments({ status = null, team = null, bodyId = null } = {}) {
  const rows = await sql(
    `WITH RECURSIVE sub(id) AS (SELECT $3::uuid WHERE $3::uuid IS NOT NULL UNION ALL SELECT b.id FROM org_bodies b JOIN sub ON b.parent_id = sub.id)
     SELECT a.*, u.full_name, u.email, u.mobile, u.avatar_url, d.name AS designation, d.requires_approval, p.name AS plan_name,
            COALESCE((SELECT SUM(r.amount) FROM payment_records r WHERE r.appointment_id = a.id AND r.status = 'verified'), 0)::int AS recorded
       FROM team_appointments a
       JOIN users u ON u.id = a.user_id
       JOIN designations d ON d.id = a.designation_id
       LEFT JOIN membership_plans p ON p.id = a.plan_id
      WHERE ($1::text IS NULL OR a.status = $1) AND ($2::text IS NULL OR a.team = $2) AND ($3::uuid IS NULL OR a.body_id IN (SELECT id FROM sub))
      ORDER BY a.created_at DESC LIMIT 2000`,
    [status, team, bodyId],
  );
  const bodies = await listBodies({ includeInactive: true });
  return rows.map((r) => {
    const a = entity(r);
    const path = pathOf(bodies, a.bodyId);
    return { ...a, teamName: teamName(a.team, path.at(-1)?.type), path: path.map((b) => b.name).join(" / ") };
  });
}

/** What someone owes right now, across everything they hold or asked for. */
export async function balanceOf(userId) {
  return quote({ userId, designation: null, plan: null });
}

/** Moves a person's applications on once they owe nothing (payment recorded, or complimentary). */
export async function advancePaid(userId, actor) {
  const { due } = await balanceOf(userId);
  if (due > 0) return [];
  const rows = await sql(
    `UPDATE team_appointments a
        SET status = CASE WHEN d.requires_approval OR a.plan_fee > 0 THEN 'pending_approval' ELSE 'approved' END,
            amount_due = 0,
            decided_at = CASE WHEN d.requires_approval OR a.plan_fee > 0 THEN a.decided_at ELSE NOW() END,
            history = a.history || $2::jsonb
       FROM designations d
      WHERE d.id = a.designation_id AND a.user_id = $1 AND a.status = 'pending_payment'
      RETURNING a.*`,
    [userId, historyEntry(actor, "paid")],
  );
  return rows.map(entity);
}

const DECIDED = {
  approved: (what) => ({ kind: "success", title: "You're on the team", message: `Your appointment as ${what} is approved. Jai Shri Shyam!` }),
  rejected: (what) => ({ kind: "warning", title: "Application not approved", message: `Your application for ${what} was not approved this time.` }),
  ended: (what) => ({ kind: "info", title: "Appointment ended", message: `Your appointment as ${what} has ended. Thank you for your seva.` }),
};

export async function decide(id, { status, adminNote, isPublic }, adminId) {
  const [current] = await sql(
    `SELECT a.*, d.name AS designation, d.validity_months, b.name AS body_name FROM team_appointments a
       JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id WHERE a.id = $1`,
    [id],
  );
  if (!current) throw ApiError.notFound("Application not found.");
  const a = entity(current);
  if (status === "approved" && !a.complimentary) {
    const { due } = await balanceOf(a.userId);
    if (due > 0) throw ApiError.conflict(`₹${due.toLocaleString("en-IN")} is still due from this person. Record the payment or make it complimentary first.`);
  }
  if (status && status !== a.status) {
    const allowed = { approved: ["pending_payment", "pending_approval", "rejected", "ended"], rejected: ["pending_payment", "pending_approval"], ended: ["approved"] };
    if (!allowed[status]?.includes(a.status)) throw ApiError.badRequest(`An application that is ${a.status.replace("_", " ")} cannot become ${status}.`);
  }
  const [row] = await sql(
    `UPDATE team_appointments
        SET status = COALESCE($2, status), admin_note = COALESCE($3, admin_note), is_public = COALESCE($4, is_public),
            decided_by = CASE WHEN $2 IS NOT NULL THEN $5::uuid ELSE decided_by END,
            decided_at = CASE WHEN $2 IS NOT NULL THEN NOW() ELSE decided_at END,
            amount_due = CASE WHEN $2 = 'approved' THEN 0 ELSE amount_due END,
            valid_until = CASE WHEN $2 = 'approved' AND $6::int IS NOT NULL THEN NOW() + make_interval(months => $6::int) ELSE valid_until END,
            history = history || $7::jsonb
      WHERE id = $1 RETURNING *`,
    [id, status ?? null, adminNote ?? null, isPublic ?? null, adminId, a.validityMonths ?? null, historyEntry("admin", status ?? "edited", { note: adminNote })],
  );
  if (status === "approved" && a.planId) await sql(`UPDATE users SET membership_plan_id = $2 WHERE id = $1`, [a.userId, a.planId]);
  if (status && DECIDED[status]) {
    await NotificationModel.notify(a.userId, {
      ...DECIDED[status](`${a.designation}, ${a.bodyName}`),
      category: "registration",
      link: "/profile#team",
      dedupeKey: `team-${status}:${id}:${Date.now()}`,
    }).catch(() => {});
  }
  await audit(adminId, `team.appointment.${status ?? "edit"}`, "team_appointment", id, { adminNote, isPublic });
  if (status) await reallocate(a.userId);
  return entity(row);
}

/** A payment the team received (cash, UPI, cheque, ...). Applications it pays for move on by themselves. */
export async function recordPayment(userId, input, adminId) {
  const [row] = await sql(
    `INSERT INTO payment_records (user_id, appointment_id, amount, method, reference, proof_url, note, source, status, received_at, recorded_by${input.changeRequestId ? ", change_request_id" : ""})
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual', 'verified', COALESCE($8::timestamptz, NOW()), $9${input.changeRequestId ? ", $10" : ""}) RETURNING *`,
    [userId, input.appointmentId ?? null, input.amount, input.method, input.reference ?? null, input.proofUrl ?? null, input.note ?? null, input.receivedAt ?? null, adminId, ...(input.changeRequestId ? [input.changeRequestId] : [])],
  );
  await audit(adminId, "team.payment.record", "payment_record", row.id, { userId, amount: input.amount, method: input.method });
  const moved = await advancePaid(userId, "admin");
  if (input.changeRequestId) await advanceChange(input.changeRequestId, "admin");
  await reallocate(userId);
  await NotificationModel.notify(userId, {
    kind: "success",
    category: "payment",
    title: `Payment of ₹${input.amount.toLocaleString("en-IN")} received`,
    message: moved.length ? "Thank you. Your application has moved on." : "Thank you. It is recorded on your account.",
    link: "/profile#team",
    dedupeKey: `team-payment:${row.id}`,
  }).catch(() => {});
  return { payment: entity(row), moved: moved.length };
}

/** Waives an application's fees, with a reason, on the record. */
export async function makeComplimentary(id, reason, adminId) {
  const [row] = await sql(
    `UPDATE team_appointments SET complimentary = TRUE, complimentary_reason = $2, amount_due = 0, history = history || $3::jsonb
      WHERE id = $1 AND status IN ('pending_payment', 'pending_approval', 'approved') RETURNING *`,
    [id, reason, historyEntry("admin", "complimentary", { reason })],
  );
  if (!row) throw ApiError.notFound("No open application found.");
  await sql(
    `INSERT INTO payment_records (user_id, appointment_id, amount, method, note, source, status, recorded_by) VALUES ($1, $2, 0, 'complimentary', $3, 'manual', 'verified', $4)`,
    [row.user_id, id, reason, adminId],
  );
  await audit(adminId, "team.appointment.complimentary", "team_appointment", id, { reason });
  await advancePaid(row.user_id, "admin");
  await reallocate(row.user_id);
  return entity(row);
}

/**
 * The admin registers someone straight into a team: an existing account, or a new one made now (they set their password with
 * "forgot password"). Payment received, or complimentary with a reason; approved and published at once if the admin says so.
 */
export async function registerByAdmin(input, adminId) {
  let userId = input.userId;
  if (!userId) {
    const { fullName, email, mobile } = input.person;
    const [taken] = await sql(`SELECT id FROM users WHERE (lower(email) = lower($1) OR mobile = $2) AND deleted_at IS NULL LIMIT 1`, [email, mobile]);
    if (taken) throw ApiError.conflict("An account with this email or mobile already exists. Choose it from the list instead.");
    const passwordHash = await bcrypt.hash(randomBytes(24).toString("base64url"), env.bcryptRounds);
    const [user] = await sql(
      `INSERT INTO users (full_name, email, mobile, password_hash, role, is_verified, location) VALUES ($1, lower($2), $3, $4, 'devotee', TRUE, $5) RETURNING id`,
      [fullName, email, mobile, passwordHash, input.person.location ?? null],
    );
    userId = user.id;
    await audit(adminId, "team.person.create", "user", userId, { fullName });
    await welcomeToNetwork(userId);
  }
  if (input.photoUrl) await sql(`UPDATE users SET avatar_url = $2 WHERE id = $1`, [userId, input.photoUrl]);

  const { body, designation, plan } = await checkChoice(input, { admin: true });
  const q = await quote({ userId, designation, plan });
  const complimentary = Boolean(input.complimentaryReason);
  const [row] = await sql(
    `INSERT INTO team_appointments (user_id, body_id, designation_id, plan_id, team, status, plan_fee, designation_fee, credit, amount_due, source, bio, tags,
                                    admin_note, complimentary, complimentary_reason, is_public, history)
     VALUES ($1, $2, $3, $4, $5, 'pending_approval', $6, $7, $8, $9, 'admin', $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb) RETURNING *`,
    [
      userId,
      body.id,
      designation.id,
      plan?.id ?? null,
      body.team,
      q.planFee,
      designation.fee,
      q.credit,
      complimentary ? 0 : q.due,
      input.bio ?? null,
      JSON.stringify(input.tags ?? []),
      input.adminNote ?? null,
      complimentary,
      input.complimentaryReason ?? null,
      input.isPublic ?? true,
      historyEntry("admin", "registered"),
    ],
  ).catch((error) => {
    if (error?.code === "23505") throw ApiError.conflict(`This person already holds or has applied for ${designation.name} in ${body.name}.`);
    throw error;
  });
  await audit(adminId, "team.appointment.register", "team_appointment", row.id, { userId, body: body.name, designation: designation.name, complimentary });

  if (complimentary) {
    await sql(
      `INSERT INTO payment_records (user_id, appointment_id, amount, method, note, source, status, recorded_by) VALUES ($1, $2, 0, 'complimentary', $3, 'manual', 'verified', $4)`,
      [userId, row.id, input.complimentaryReason, adminId],
    );
  } else if (input.payment) {
    await recordPayment(userId, { ...input.payment, appointmentId: row.id }, adminId);
  }

  // still owing (and not complimentary): it waits for payment
  const { due } = await balanceOf(userId);
  if (!complimentary && due > 0) {
    await sql(`UPDATE team_appointments SET status = 'pending_payment', amount_due = $2 WHERE id = $1`, [row.id, due]);
    // the fee is shown to them only now: the pop-up offers the breakdown and "Pay now"
    await NotificationModel.notify(userId, {
      kind: "info",
      category: "payment",
      title: `Pay the fee for ${designation.name}`,
      message: `The team has registered you as ${designation.name}, ${body.name}. Pay ₹${due.toLocaleString("en-IN")} to confirm it.`,
      link: "/profile#team",
      dedupeKey: `team-registered-due:${row.id}`,
      data: { type: "payment_request", appointmentId: row.id, amount: due },
    }).catch(() => {});
    await reallocate(userId);
    return { appointment: { ...entity(row), status: "pending_payment", amountDue: due }, due };
  }
  if (input.approve) return { appointment: await decide(row.id, { status: "approved" }, adminId), due: 0 };
  await reallocate(userId);
  return { appointment: entity(row), due: 0 };
}
