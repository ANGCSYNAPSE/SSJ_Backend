import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { attachUserIfPresent, requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import {
  NEEDS_UPDATE,
  TEAMS,
  TEAM_NAMES,
  apply,
  designationSeats,
  balanceOf,
  createBody,
  decide,
  deleteBody,
  deleteDesignation,
  deletePlan,
  listAppointments,
  listBodies,
  listDesignations,
  listPlans,
  makeComplimentary,
  membersUnder,
  missingSchema,
  myTeam,
  quote,
  readRules,
  recordPayment,
  registerByAdmin,
  saveDesignation,
  savePlan,
  saveRules,
  updateBody,
  withdraw,
} from "../services/teams.service.js";
import { sql } from "../config/database.js";
import {
  acceptChange,
  approveChange,
  cancelChange,
  createChange,
  declineChange,
  listChanges,
  refundRecord,
  setDiscount,
  startPayment,
  statementOf,
  verifyPayment,
  waiveChange,
} from "../services/teamPayments.service.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { myPlace, peopleIn, personDetails, placeCounts } from "../services/places.service.js";
import {
  applySchema,
  bodySchema,
  complimentarySchema,
  decideSchema,
  designationSchema,
  paymentSchema,
  planSchema,
  quoteSchema,
  registerSchema,
  teamRulesSchema,
  changeSchema,
  discountSchema,
  optionalReasonSchema,
  payStartSchema,
  payVerifySchema,
  reasonSchema,
  refundSchema,
  updateBodySchema,
} from "../validators/teams.validator.js";

/**
 * @openapi
 * /api/v1/teams:
 *   get:
 *     tags: [Teams]
 *     summary: "The three teams, every body (a flat list with parentId; build the tree), membership categories and body types"
 * /api/v1/teams/bodies/{id}/members:
 *   get:
 *     tags: [Teams]
 *     summary: "Published members in a body and below it (?scope=all|direct|<body type>&q=&offset=). Name, photo, designation and place only."
 * /api/v1/teams/bodies/{id}/designations:
 *   get:
 *     tags: [Teams]
 *     summary: The designations open in a body (on, meant for its team and type, with a place left)
 * /api/v1/teams/quote:
 *   post:
 *     tags: [Teams]
 *     summary: "The fee breakdown for { bodyId, designationId, planId? }; signed in, it counts what the person already holds and paid"
 * /api/v1/teams/apply:
 *   post:
 *     tags: [Teams]
 *     summary: Apply to join a body with a designation (and a membership category)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/team:
 *   get:
 *     tags: [Teams]
 *     summary: My applications and appointments, what I owe, my payments, and who I work with and report to
 *     security: [{ bearerAuth: [] }]
 * /api/v1/teams/places:
 *   get:
 *     tags: [Teams]
 *     summary: "How many people live in each place, from their profiles: { counts: { [bodyId]: n }, total }"
 * /api/v1/teams/bodies/{id}/people:
 *   get:
 *     tags: [Teams]
 *     summary: "The people who live in a place and below it, from their profiles (short cards; ?q= &offset=)"
 * /api/v1/teams/my-place:
 *   get:
 *     tags: [Teams]
 *     summary: "My own place in the National Team's tree, from my profile: { path: [bodyId] }"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/teams/register:
 *   post:
 *     tags: [Teams]
 *     summary: Register a person (existing or new) straight into a team, with payment received or complimentary (admin)
 *     security: [{ bearerAuth: [] }]
 */

const uuid = z.string().uuid();
const needId = (value, what = "Not found.") => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound(what);
  return value;
};
const needsUpdate = (error) => {
  if (missingSchema(error)) throw ApiError.serviceUnavailable(NEEDS_UPDATE);
  throw error;
};
const run = (fn) => asyncHandler(async (req, res, next) => fn(req, res, next).catch(needsUpdate));

/* ───────── Public ───────── */

export const teamsRouter = Router();

teamsRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    const rules = await readRules();
    try {
      const [bodies, plans] = await Promise.all([listBodies(), listPlans()]);
      const teams = TEAMS.map((key) => ({ key, name: TEAM_NAMES[key], rootId: bodies.find((b) => b.team === key && !b.parentId)?.id ?? null }));
      sendSuccess(res, { data: { ready: true, teams, bodies, plans, bodyTypes: rules.bodyTypes } });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      // before the database update the site keeps its older team pages
      sendSuccess(res, { data: { ready: false, teams: [], bodies: [], plans: [], bodyTypes: rules.bodyTypes } });
    }
  }),
);

// how many people live in each place (from their profiles), everyone below it included
teamsRouter.get(
  "/places",
  run(async (_req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    sendSuccess(res, { data: await placeCounts() });
  }),
);

// the people who live in a place and below it (from their profiles): short cards, never an address or email; the phone
// number only to someone signed in, of those who chose to show it
teamsRouter.get(
  "/bodies/:id/people",
  attachUserIfPresent,
  run(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
    const offset = Math.max(0, Math.min(100_000, Number(req.query.offset) || 0));
    sendSuccess(res, { data: await peopleIn(needId(req.params.id), { q, offset, withPhone: Boolean(req.user) }) });
  }),
);

// the signed-in person's own place in the National Team's tree, from their profile
teamsRouter.get(
  "/my-place",
  requireAuth,
  run(async (req, res) => sendSuccess(res, { data: await myPlace(req.user.id) })),
);

// the published members of a body, each with their card details (the phone number as above)
teamsRouter.get(
  "/bodies/:id/members",
  attachUserIfPresent,
  run(async (req, res) => {
    const scope = typeof req.query.scope === "string" && req.query.scope ? req.query.scope.slice(0, 40) : "all";
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
    const offset = Math.max(0, Math.min(10_000, Number(req.query.offset) || 0));
    const rows = await membersUnder(needId(req.params.id), { scope, q, offset });
    const details = await personDetails(
      rows.map((r) => r.userId),
      { withPhone: Boolean(req.user) },
    ).catch(() => new Map());
    sendSuccess(res, { data: rows.map((r) => ({ ...r, person: details.get(r.userId) ?? null })) });
  }),
);

// every designation of the place, full ones too, each with how many places are left and who holds it now (with their card
// details, as on the team page: the phone number only to someone signed in, of those who chose to show it)
teamsRouter.get(
  "/bodies/:id/designations",
  attachUserIfPresent,
  run(async (req, res) => {
    const rows = await designationSeats(needId(req.params.id));
    const details = await personDetails(
      rows.flatMap((d) => d.holders.map((h) => h.id)),
      { withPhone: Boolean(req.user) },
    ).catch(() => new Map());
    sendSuccess(res, {
      data: rows.map((d) => ({
        id: d.id,
        name: d.name,
        fee: d.fee,
        requiresApproval: d.requiresApproval,
        seatsLeft: d.seatsLeft,
        vacancies: d.vacancies ?? null,
        full: d.full,
        holders: d.holders.map((h) => ({ ...h, person: details.get(h.id) ?? null })),
        responsibilities: d.responsibilities ?? null,
        benefits: d.benefits ?? [],
        eligiblePlans: d.eligiblePlans ?? [],
        requiredDocuments: d.requiredDocuments ?? [],
        validityMonths: d.validityMonths ?? null,
      })),
    });
  }),
);

teamsRouter.post(
  "/quote",
  attachUserIfPresent,
  validate(quoteSchema),
  run(async (req, res) => {
    const { designationId, planId } = req.validated;
    const [designation] = await sql(`SELECT * FROM designations WHERE id = $1 AND is_active`, [designationId]);
    const [plan] = planId ? await sql(`SELECT * FROM membership_plans WHERE id = $1 AND is_active`, [planId]) : [null];
    if (!designation || (planId && !plan)) throw ApiError.badRequest("Choose a designation and a membership category.");
    sendSuccess(res, { data: await quote({ userId: req.user?.id ?? null, designation: rowToEntity(designation), plan: rowToEntity(plan) }) });
  }),
);

teamsRouter.post(
  "/apply",
  requireAuth,
  validate(applySchema),
  run(async (req, res) => {
    const { appointment, quote: q } = await apply(req.user.id, req.validated);
    const message =
      appointment.status === "approved"
        ? "You're on the team. Jai Shri Shyam!"
        : appointment.status === "pending_payment"
          ? `Application saved. ₹${q.due.toLocaleString("en-IN")} is to be paid.`
          : "Application sent for approval.";
    sendSuccess(res, { status: 201, message, data: { appointment, quote: q } });
  }),
);

/* ───────── A person's own ───────── */

export const myTeamRouter = Router();

myTeamRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    try {
      const team = await myTeam(req.user.id);
      const statement = await statementOf(req.user.id).catch((error) => {
        if (missingSchema(error)) return null;
        throw error;
      });
      sendSuccess(res, { data: { ...team, statement } });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      sendSuccess(res, { data: { membership: null, appointments: [], payments: [], paid: { joining: 0, recorded: 0, total: 0 }, owed: 0 } });
    }
  }),
);

myTeamRouter.post(
  "/pay",
  requireAuth,
  validate(payStartSchema),
  run(async (req, res) => sendSuccess(res, { data: await startPayment(req.user, req.validated) })),
);

myTeamRouter.post(
  "/pay/verify",
  requireAuth,
  validate(payVerifySchema),
  run(async (req, res) => {
    const { status } = await verifyPayment(req.user.id, req.validated);
    sendSuccess(res, { message: status === "verified" ? "Payment received. Thank you!" : "Your payment is being confirmed. It will show here shortly.", data: { status } });
  }),
);

myTeamRouter.post(
  "/changes/:id/accept",
  requireAuth,
  run(async (req, res) => sendSuccess(res, { message: "Accepted.", data: await acceptChange(req.user.id, needId(req.params.id)) })),
);

myTeamRouter.post(
  "/changes/:id/decline",
  requireAuth,
  run(async (req, res) => sendSuccess(res, { message: "Declined. Your designation stays as it is.", data: await declineChange(req.user.id, needId(req.params.id)) })),
);

myTeamRouter.post(
  "/:id/change",
  requireAuth,
  validate(changeSchema),
  run(async (req, res) => {
    const change = await createChange({ ...req.validated, userId: req.user.id, appointmentId: needId(req.params.id) }, { by: "user" });
    sendSuccess(res, { status: 201, message: change.status === "completed" ? "Your designation is changed." : "Request sent.", data: change });
  }),
);

myTeamRouter.post(
  "/:id/withdraw",
  requireAuth,
  run(async (req, res) => sendSuccess(res, { message: "Application withdrawn.", data: await withdraw(req.user.id, needId(req.params.id)) })),
);

/* ───────── Admin (mounted under /admin/teams, behind the admin guard) ───────── */

export const adminTeamsRouter = Router();

adminTeamsRouter.get("/rules", asyncHandler(async (_req, res) => sendSuccess(res, { data: await readRules() })));
adminTeamsRouter.put(
  "/rules",
  validate(teamRulesSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveRules(req.validated, req.user.id) })),
);

adminTeamsRouter.get(
  "/bodies",
  run(async (_req, res) => {
    const bodies = await listBodies({ includeInactive: true });
    sendSuccess(res, { data: { teams: TEAMS.map((key) => ({ key, name: TEAM_NAMES[key], rootId: bodies.find((b) => b.team === key && !b.parentId)?.id ?? null })), bodies } });
  }),
);
adminTeamsRouter.post(
  "/bodies",
  validate(bodySchema),
  run(async (req, res) => sendSuccess(res, { status: 201, message: "Body added.", data: await createBody(req.validated, req.user.id) })),
);
adminTeamsRouter.patch(
  "/bodies/:id",
  validate(updateBodySchema),
  run(async (req, res) => sendSuccess(res, { message: "Saved.", data: await updateBody(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.delete(
  "/bodies/:id",
  run(async (req, res) => {
    await deleteBody(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: "Body deleted.", data: null });
  }),
);

adminTeamsRouter.get("/plans", run(async (_req, res) => sendSuccess(res, { data: await listPlans({ includeInactive: true }) })));
adminTeamsRouter.post("/plans", validate(planSchema), run(async (req, res) => sendSuccess(res, { status: 201, message: "Added.", data: await savePlan(null, req.validated, req.user.id) })));
adminTeamsRouter.patch(
  "/plans/:id",
  validate(planSchema),
  run(async (req, res) => sendSuccess(res, { message: "Saved.", data: await savePlan(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.delete(
  "/plans/:id",
  run(async (req, res) => {
    const { deleted } = await deletePlan(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: deleted ? "Deleted." : "It is in use, so it was switched off instead.", data: { deleted } });
  }),
);

adminTeamsRouter.get("/designations", run(async (_req, res) => sendSuccess(res, { data: await listDesignations({ includeInactive: true }) })));
adminTeamsRouter.post(
  "/designations",
  validate(designationSchema),
  run(async (req, res) => sendSuccess(res, { status: 201, message: "Added.", data: await saveDesignation(null, req.validated, req.user.id) })),
);
adminTeamsRouter.patch(
  "/designations/:id",
  validate(designationSchema),
  run(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveDesignation(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.delete(
  "/designations/:id",
  run(async (req, res) => {
    const { deleted } = await deleteDesignation(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: deleted ? "Deleted." : "People hold or applied for it, so it was switched off instead.", data: { deleted } });
  }),
);

adminTeamsRouter.get(
  "/appointments",
  run(async (req, res) => {
    const str = (v) => (typeof v === "string" && v ? v : null);
    const bodyId = str(req.query.bodyId);
    sendSuccess(res, { data: await listAppointments({ status: str(req.query.status), team: str(req.query.team), bodyId: bodyId ? needId(bodyId) : null }) });
  }),
);
adminTeamsRouter.patch(
  "/appointments/:id",
  validate(decideSchema),
  run(async (req, res) => sendSuccess(res, { message: "Saved.", data: await decide(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.post(
  "/appointments/:id/complimentary",
  validate(complimentarySchema),
  run(async (req, res) => sendSuccess(res, { message: "Made complimentary.", data: await makeComplimentary(needId(req.params.id), req.validated.reason, req.user.id) })),
);

adminTeamsRouter.post(
  "/payments",
  validate(paymentSchema),
  run(async (req, res) => {
    const { userId, ...payment } = req.validated;
    const result = await recordPayment(userId, payment, req.user.id);
    sendSuccess(res, { status: 201, message: result.moved ? "Payment recorded; the application moved on." : "Payment recorded.", data: result });
  }),
);

adminTeamsRouter.get(
  "/people/:userId/balance",
  run(async (req, res) => sendSuccess(res, { data: await balanceOf(needId(req.params.userId)) })),
);

adminTeamsRouter.post(
  "/register",
  validate(registerSchema),
  run(async (req, res) => {
    const { appointment, due } = await registerByAdmin(req.validated, req.user.id);
    const message = due > 0 ? `Registered. ₹${due.toLocaleString("en-IN")} is still due before approval.` : appointment.status === "approved" ? "Registered and published." : "Registered; waiting for approval.";
    sendSuccess(res, { status: 201, message, data: { appointment, due } });
  }),
);

/* designation changes, refunds, discounts and statements */

adminTeamsRouter.get(
  "/changes",
  run(async (req, res) => sendSuccess(res, { data: await listChanges({ status: typeof req.query.status === "string" && req.query.status ? req.query.status : null }) })),
);
adminTeamsRouter.post(
  "/appointments/:id/change",
  validate(changeSchema),
  run(async (req, res) => {
    const change = await createChange({ ...req.validated, appointmentId: needId(req.params.id) }, { by: "admin", adminId: req.user.id });
    sendSuccess(res, { status: 201, message: "Offered. The person is asked to accept it.", data: change });
  }),
);
adminTeamsRouter.post("/changes/:id/approve", run(async (req, res) => sendSuccess(res, { message: "Changed.", data: await approveChange(needId(req.params.id), req.user.id) })));
adminTeamsRouter.post(
  "/changes/:id/cancel",
  validate(optionalReasonSchema),
  run(async (req, res) => sendSuccess(res, { message: "Withdrawn.", data: await cancelChange(needId(req.params.id), req.user.id, req.validated.reason) })),
);
adminTeamsRouter.post(
  "/changes/:id/waive",
  validate(reasonSchema),
  run(async (req, res) => sendSuccess(res, { message: "Waived.", data: await waiveChange(needId(req.params.id), req.validated.reason, req.user.id) })),
);
adminTeamsRouter.post(
  "/payments/:id/refund",
  validate(refundSchema),
  run(async (req, res) => sendSuccess(res, { message: "Refund recorded.", data: await refundRecord(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.post(
  "/appointments/:id/discount",
  validate(discountSchema),
  run(async (req, res) => sendSuccess(res, { message: "Discount saved.", data: await setDiscount(needId(req.params.id), req.validated, req.user.id) })),
);
adminTeamsRouter.get(
  "/people/:userId/statement",
  run(async (req, res) => sendSuccess(res, { data: await statementOf(needId(req.params.userId), { forAdmin: true }) })),
);
