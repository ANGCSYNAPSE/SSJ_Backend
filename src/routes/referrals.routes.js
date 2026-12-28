import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { availabilityLimiter } from "../middleware/rateLimiter.js";
import { ReferralModel, isMissingSchema, normaliseCode } from "../models/referral.model.js";
import { isVolunteerOnly } from "../services/access.service.js";
import {
  adjust,
  adminDetail,
  branch,
  changeCode,
  checkCode,
  ledgerOf,
  listMilestones,
  markRankSeen,
  myRank,
  overview,
  readRules,
  recalculate,
  reverse,
  roots,
  saveMilestones,
  saveRules,
  summaryFor,
} from "../services/referrals.service.js";
import { adjustPointsSchema, changeCodeSchema, milestonesSchema, referralRulesSchema, reverseEntrySchema } from "../validators/referrals.validator.js";

/**
 * Refer and earn: each person shares their code (or link); when someone registers with it, the owner and the new person
 * both earn points (see the referral model for how many).
 */

/**
 * @openapi
 * /api/v1/me/referrals:
 *   get:
 *     tags: [Referrals]
 *     summary: My referral code and link, my points, and the people who joined with my code
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ code, link, pointsPerReferral, welcomePoints, points, referralPoints, welcomeEarned, count, invitedBy, people[] }" }
 * /api/v1/referrals/{code}:
 *   get:
 *     tags: [Referrals]
 *     summary: Check a referral code before registering (answers with the owner's first name)
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ code, name, points }" }
 *       404: { description: No such code }
 * /api/v1/admin/referrals:
 *   get:
 *     tags: [Referrals]
 *     summary: Everyone's code, points and referrals, and the latest referrals (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ pointsPerReferral, welcomePoints, totals, people[], recent[] }" }
 * /api/v1/me/referrals/tree:
 *   get:
 *     tags: [Referrals]
 *     summary: "The people one person in my network referred (?parent=<id>, default me). Only my own network, never anyone above me."
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/referrals/ledger:
 *   get:
 *     tags: [Referrals]
 *     summary: "My points, entry by entry, newest first (?before=<ISO date> for more)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/rules:
 *   get:
 *     tags: [Referrals]
 *     summary: "The referral rules: { joinerPoints, levelPoints[], deeperPoints, milestoneBasis } (admin)"
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [Referrals]
 *     summary: Change the referral rules; they apply to new referrals (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/milestones:
 *   get:
 *     tags: [Referrals]
 *     summary: Network milestones and how many have reached each (admin)
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [Referrals]
 *     summary: "Save the whole milestone list: { milestones: [{ id?, level, name, target, points, benefits?, isActive }] } (admin)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/tree:
 *   get:
 *     tags: [Referrals]
 *     summary: "The whole tree, one branch at a time (?parent=<id>; none = the people at the top) (admin)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/recalculate:
 *   post:
 *     tags: [Referrals]
 *     summary: Pay what earlier referrals have not paid under today's rules (upline levels, milestones); nothing is paid twice (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/ledger/{entryId}/reverse:
 *   post:
 *     tags: [Referrals]
 *     summary: "Reverse one ledger entry. Body: { reason } (admin)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/{userId}/adjust:
 *   post:
 *     tags: [Referrals]
 *     summary: "Add or take away points by hand. Body: { points, reason } (admin)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/referrals/{userId}:
 *   get:
 *     tags: [Referrals]
 *     summary: One person's code, points, network, who is above them, and their ledger (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The summary }
 */
const notReady = (error) => {
  if (isMissingSchema(error)) throw ApiError.serviceUnavailable("Referrals are not switched on yet. Please try again later.");
  throw error;
};

const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";
const needsUpdate = (error) => {
  if (isMissingSchema(error)) throw ApiError.serviceUnavailable(NEEDS_UPDATE);
  throw error;
};
const uuid = z.string().uuid();
const needId = (value) => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound();
  return value;
};

/** Refer & Earn is not part of a volunteer-only account. */
const noVolunteerOnly = asyncHandler(async (req, _res, next) => {
  if (await isVolunteerOnly(req.user.id)) {
    throw ApiError.forbidden("Refer & Earn opens when you pay the membership fee, give a seva or register with us.");
  }
  next();
});

const linkFor = (code) => (code ? `${env.siteUrl}/signup?ref=${code}` : null);

/** Mounted at /api/v1/me/referrals. */
export const referralMeRouter = Router();

referralMeRouter.get(
  "/",
  requireAuth,
  noVolunteerOnly,
  asyncHandler(async (req, res) => {
    const summary = await summaryFor(req.user.id).catch(notReady);
    sendSuccess(res, { data: { ...summary, link: linkFor(summary.code) } });
  }),
);

referralMeRouter.get(
  "/tree",
  requireAuth,
  noVolunteerOnly,
  asyncHandler(async (req, res) => {
    const parent = typeof req.query.parent === "string" && req.query.parent ? needId(req.query.parent) : req.user.id;
    sendSuccess(res, { data: await branch(parent, req.user.id).catch(notReady) });
  }),
);

referralMeRouter.get(
  "/ledger",
  requireAuth,
  noVolunteerOnly,
  asyncHandler(async (req, res) => {
    const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : null;
    sendSuccess(res, { data: await ledgerOf(req.user.id, { before }).catch(needsUpdate) });
  }),
);

/** My rank (Bronze 3 … Arc 1), the next one, and a rank reached but not yet shown (the site celebrates it once). */
referralMeRouter.get(
  "/rank",
  requireAuth,
  noVolunteerOnly,
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await myRank(req.user.id).catch(needsUpdate) });
  }),
);

/** The new rank has been shown. */
referralMeRouter.post(
  "/rank/seen",
  requireAuth,
  noVolunteerOnly,
  asyncHandler(async (req, res) => {
    await markRankSeen(req.user.id).catch(needsUpdate);
    sendSuccess(res, { data: { ok: true } });
  }),
);

/** Whether a code the person is typing is free (asked as they type, so on the looser availability limit). */
referralMeRouter.get(
  "/code-check",
  requireAuth,
  noVolunteerOnly,
  availabilityLimiter,
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await checkCode(req.user.id, String(req.query.code ?? "")).catch(needsUpdate) });
  }),
);

/** The person chooses their own code. The old one keeps working for them. */
referralMeRouter.patch(
  "/code",
  requireAuth,
  noVolunteerOnly,
  validate(changeCodeSchema),
  asyncHandler(async (req, res) => {
    const result = await changeCode(req.user.id, req.validated.code, { slot: req.validated.slot ?? 1 });
    sendSuccess(res, {
      message: "Your referral code is saved. Your old code and links still work.",
      data: { ...result, link: linkFor(result.code) },
    });
  }),
);

/** Mounted at /api/v1/referrals. Public: the signup form checks a typed code here. */
export const referralsRouter = Router();

referralsRouter.get(
  "/:code",
  availabilityLimiter,
  asyncHandler(async (req, res) => {
    const code = normaliseCode(req.params.code);
    const owner = code ? await ReferralModel.findOwner(code).catch(notReady) : null;
    if (!owner) throw ApiError.notFound("This referral code was not found.");
    sendSuccess(res, { data: { code, name: owner.fullName.trim().split(/\s+/)[0], points: (await readRules()).joinerPoints } });
  }),
);

/** Mounted at /api/v1/admin/referrals, behind the admin guard. */
export const adminReferralsRouter = Router();

adminReferralsRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await overview().catch(notReady) });
  }),
);

// lists and actions that are not one person's: declared before "/:userId"
adminReferralsRouter.get(
  "/rules",
  asyncHandler(async (_req, res) => sendSuccess(res, { data: await readRules() })),
);

adminReferralsRouter.put(
  "/rules",
  validate(referralRulesSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Saved. The new rules apply to people who join from now on.", data: await saveRules(req.validated, req.user.id) });
  }),
);

adminReferralsRouter.get(
  "/milestones",
  asyncHandler(async (_req, res) => {
    const rows = await listMilestones().catch((error) => {
      if (isMissingSchema(error)) return [];
      throw error;
    });
    sendSuccess(res, {
      data: rows.map((m) => ({ id: m.id, level: m.level, name: m.name, tier: m.tier ?? null, division: m.division ?? null, target: m.target, points: m.points, benefits: m.benefits ?? null, isActive: m.is_active, achieved: m.achieved, retired: Boolean(m.retired) })),
    });
  }),
);

adminReferralsRouter.put(
  "/milestones",
  validate(milestonesSchema),
  asyncHandler(async (req, res) => {
    const { milestones, awarded } = await saveMilestones(req.validated.milestones, req.user.id).catch(needsUpdate);
    sendSuccess(res, {
      message: awarded ? `Saved. ${awarded} milestones were reached under the new targets.` : "Saved.",
      data: milestones.map((m) => ({ id: m.id, level: m.level, name: m.name, tier: m.tier ?? null, division: m.division ?? null, target: m.target, points: m.points, benefits: m.benefits ?? null, isActive: m.is_active, achieved: m.achieved, retired: Boolean(m.retired) })),
    });
  }),
);

adminReferralsRouter.get(
  "/tree",
  asyncHandler(async (req, res) => {
    const parent = typeof req.query.parent === "string" && req.query.parent ? needId(req.query.parent) : null;
    sendSuccess(res, { data: await (parent ? branch(parent) : roots()).catch(notReady) });
  }),
);

adminReferralsRouter.post(
  "/recalculate",
  asyncHandler(async (req, res) => {
    const result = await recalculate(req.user.id).catch(needsUpdate);
    sendSuccess(res, {
      message: result.credited || result.milestones ? `${result.credited} credits (${result.points} points) and ${result.milestones} milestones added.` : "Everything is already paid.",
      data: result,
    });
  }),
);

adminReferralsRouter.post(
  "/ledger/:entryId/reverse",
  validate(reverseEntrySchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Reversed.", data: await reverse(needId(req.params.entryId), req.validated.reason, req.user.id).catch(needsUpdate) });
  }),
);

adminReferralsRouter.post(
  "/:userId/adjust",
  validate(adjustPointsSchema),
  asyncHandler(async (req, res) => {
    const row = await adjust(needId(req.params.userId), req.validated.points, req.validated.reason, req.user.id, req.validated.kind).catch(needsUpdate);
    sendSuccess(res, { status: 201, message: "Points adjusted.", data: row });
  }),
);

/** The admin changes someone's code (no limit). */
adminReferralsRouter.patch(
  "/:userId/code",
  validate(changeCodeSchema),
  asyncHandler(async (req, res) => {
    const result = await changeCode(needId(req.params.userId), req.validated.code, { adminId: req.user.id, slot: req.validated.slot ?? 1 });
    sendSuccess(res, { message: `Code changed to ${result.code}. The old code still works.`, data: { ...result, link: linkFor(result.code) } });
  }),
);

adminReferralsRouter.get(
  "/:userId",
  asyncHandler(async (req, res) => {
    const summary = await adminDetail(needId(req.params.userId)).catch(notReady);
    sendSuccess(res, { data: { ...summary, link: linkFor(summary.code) } });
  }),
);
