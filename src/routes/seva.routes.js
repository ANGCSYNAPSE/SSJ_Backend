import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate, validateQuery } from "../middleware/validate.js";
import { cancel, deleteActivity, join, listActivities, listParticipations, mine, reject, report, saveActivity, undo, verify } from "../services/sevaActivities.service.js";
import { overviewFor, reviewsOf } from "../services/overview.service.js";
import { activitySchema, joinSchema, noteSchema, participationQuerySchema, reportSchema, updateActivitySchema, verifySchema } from "../validators/seva.validator.js";

/**
 * @openapi
 * /api/v1/seva-activities:
 *   get:
 *     tags: [Seva activities]
 *     summary: Seva activities open to join (upcoming and live)
 * /api/v1/me/seva:
 *   get:
 *     tags: [Seva activities]
 *     summary: My seva (joined, reported, verified) and what counts
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/seva/report:
 *   post:
 *     tags: [Seva activities]
 *     summary: Report seva I did on my own, for the team to verify
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/seva/{activityId}/join:
 *   post:
 *     tags: [Seva activities]
 *     summary: Join a seva activity
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/seva/{id}/cancel:
 *   post:
 *     tags: [Seva activities]
 *     summary: Withdraw from a seva (or a report) not yet verified
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/overview:
 *   get:
 *     tags: [Profile]
 *     summary: My profile's numbers (membership, team, points, referrals, seva, events, certificates, verification)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/reviews:
 *   get:
 *     tags: [Profile]
 *     summary: The event reviews I have written
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/seva-activities:
 *   get:
 *     tags: [Seva activities]
 *     summary: Every seva activity, with how many joined and were verified (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/seva-activities/participations:
 *   get:
 *     tags: [Seva activities]
 *     summary: Seva taken part in or reported, to verify (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/seva-activities/verify:
 *   post:
 *     tags: [Seva activities]
 *     summary: Verify seva (points to the ledger, certificate where it gives one) (admin)
 *     security: [{ bearerAuth: [] }]
 */

const uuid = z.string().uuid();
const needId = (value, what = "Not found.") => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound(what);
  return value;
};

/* ───────── Public ───────── */

export const sevaActivitiesRouter = Router();
sevaActivitiesRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    const items = await listActivities({ scope: "public" }).catch((error) => {
      if (error?.statusCode === 503) return [];
      throw error;
    });
    sendSuccess(res, { data: items.map(({ createdBy: _c, ...a }) => a) });
  }),
);

/* ───────── The person's own ───────── */

export const mySevaRouter = Router();
mySevaRouter.use(requireAuth);
mySevaRouter.get(
  "/",
  asyncHandler(async (req, res) => sendSuccess(res, { data: await mine(req.user.id) })),
);
mySevaRouter.post(
  "/report",
  validate(reportSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { status: 201, message: "Thank you! The team will verify your seva.", data: await report(req.user.id, req.validated) })),
);
mySevaRouter.post(
  "/:activityId/join",
  validate(joinSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { status: 201, message: "You have joined. Jai Shri Shyam!", data: await join(req.user.id, needId(req.params.activityId, "Seva activity not found."), req.validated.note) })),
);
mySevaRouter.post(
  "/:id/cancel",
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Withdrawn.", data: await cancel(req.user.id, needId(req.params.id)) })),
);

// mounted at /me beside the other /me routes, so each route asks for sign-in itself
export const myOverviewRouter = Router();
myOverviewRouter.get(
  "/overview",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await overviewFor(req.user.id);
    if (!data) throw ApiError.notFound("Account not found.");
    sendSuccess(res, { data });
  }),
);
myOverviewRouter.get(
  "/reviews",
  requireAuth,
  asyncHandler(async (req, res) => sendSuccess(res, { data: await reviewsOf(req.user.id) })),
);

/* ───────── Admin (mounted under /admin/seva-activities, behind the admin guard) ───────── */

export const adminSevaActivitiesRouter = Router();
adminSevaActivitiesRouter.get(
  "/",
  asyncHandler(async (_req, res) => sendSuccess(res, { data: await listActivities() })),
);
adminSevaActivitiesRouter.post(
  "/",
  validate(activitySchema),
  asyncHandler(async (req, res) => sendSuccess(res, { status: 201, message: "Seva activity added.", data: await saveActivity(null, req.validated, req.user.id) })),
);
adminSevaActivitiesRouter.get(
  "/participations",
  validateQuery(participationQuerySchema),
  asyncHandler(async (req, res) => sendSuccess(res, { data: await listParticipations(req.validatedQuery) })),
);
adminSevaActivitiesRouter.post(
  "/verify",
  validate(verifySchema),
  asyncHandler(async (req, res) => {
    const { ids, ...options } = req.validated;
    const result = await verify(ids, options, req.user.id);
    sendSuccess(res, { message: result.verified ? `${result.verified} verified.` : "Nothing to verify: they were verified already.", data: result });
  }),
);
adminSevaActivitiesRouter.post(
  "/participations/:id/reject",
  validate(noteSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Marked as not verified.", data: await reject(needId(req.params.id), req.validated.note, req.user.id) })),
);
adminSevaActivitiesRouter.post(
  "/participations/:id/undo",
  validate(noteSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Verification undone: points reversed and certificate revoked.", data: await undo(needId(req.params.id), req.validated.note, req.user.id) })),
);
adminSevaActivitiesRouter.patch(
  "/:id",
  validate(updateActivitySchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveActivity(needId(req.params.id), req.validated, req.user.id) })),
);
adminSevaActivitiesRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const result = await deleteActivity(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: result.message, data: result });
  }),
);
