import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { availabilityLimiter } from "../middleware/rateLimiter.js";
import { ReferralModel, WELCOME_POINTS, isMissingSchema, normaliseCode } from "../models/referral.model.js";
import { isVolunteerOnly } from "../services/access.service.js";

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
 * /api/v1/admin/referrals/{userId}:
 *   get:
 *     tags: [Referrals]
 *     summary: One person's code, points, who referred them and who they referred (admin)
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

const linkFor = (code) => (code ? `${env.siteUrl}/signup?ref=${code}` : null);

/** Mounted at /api/v1/me/referrals. */
export const referralMeRouter = Router();

referralMeRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (await isVolunteerOnly(req.user.id)) {
      throw ApiError.forbidden("Refer & Earn opens when you become a member, give a seva or register with us.");
    }
    const summary = await ReferralModel.summaryFor(req.user.id).catch(notReady);
    sendSuccess(res, { data: { ...summary, link: linkFor(summary.code) } });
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
    sendSuccess(res, { data: { code, name: owner.fullName.trim().split(/\s+/)[0], points: WELCOME_POINTS } });
  }),
);

/** Mounted at /api/v1/admin/referrals, behind the admin guard. */
export const adminReferralsRouter = Router();

adminReferralsRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await ReferralModel.overview().catch(notReady) });
  }),
);

adminReferralsRouter.get(
  "/:userId",
  asyncHandler(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.userId).success) throw ApiError.notFound();
    const summary = await ReferralModel.summaryFor(req.params.userId).catch(notReady);
    sendSuccess(res, { data: { ...summary, link: linkFor(summary.code) } });
  }),
);
