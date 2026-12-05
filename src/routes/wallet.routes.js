import { Router } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { quoteQuerySchema, redemptionConfigSchema, restorePointsSchema } from "../validators/wallet.validator.js";
import { historyOf, quote, readConfig, refund, rewardStats, saveConfig, walletOf } from "../services/wallet.service.js";

/**
 * @openapi
 * /api/v1/me/wallet:
 *   get:
 *     tags: [Wallet]
 *     summary: The signed-in person's points wallet
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ earned, available, redeemed, reserved, saved, availableValue, pointsPerRupee, minPoints, maxPointsPerOrder, services }" }
 * /api/v1/me/wallet/quote:
 *   get:
 *     tags: [Wallet]
 *     summary: The points discount on a payment, worked out on the server
 *     description: "?service=seva|registration&price=1100&points=200 (points left out = as many as allowed). The payment endpoints work it out again themselves; this is only for showing it before paying."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ price, available, maxPoints, maxDiscount, points, discount, payable, allowed, reason? }" }
 * /api/v1/me/wallet/history:
 *   get:
 *     tags: [Wallet]
 *     summary: Every point earned, spent and given back, newest first (?before=ISO date for the next page)
 *     security: [{ bearerAuth: [] }]
 */
export const walletMeRouter = Router();
walletMeRouter.use(requireAuth);

walletMeRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await walletOf(req.user.id) });
  }),
);

walletMeRouter.get(
  "/quote",
  asyncHandler(async (req, res) => {
    const parsed = quoteQuerySchema.safeParse(req.query);
    if (!parsed.success) throw ApiError.badRequest("Give the service and the price.");
    const { service, price, points } = parsed.data;
    sendSuccess(res, { data: await quote(req.user.id, service, price, points ?? null) });
  }),
);

walletMeRouter.get(
  "/history",
  asyncHandler(async (req, res) => {
    const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : null;
    sendSuccess(res, { data: await historyOf(req.user.id, { before, limit: 50 }) });
  }),
);

/**
 * @openapi
 * /api/v1/admin/rewards/stats:
 *   get:
 *     tags: [Wallet]
 *     summary: Rewards at a glance (admin) — ?period=day|week|month
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ totals: { users, masterPoints, referralRewards, welcomeBonuses, referralBonuses, pointsRedeemed, discountRupees, outstandingPoints, ... }, series[], mainAccount, masterHistory[], config, rules }" }
 * /api/v1/admin/rewards/config:
 *   get:
 *     tags: [Wallet]
 *     summary: The settings for spending points (admin)
 *   put:
 *     tags: [Wallet]
 *     summary: Change them (admin, referrals.manage)
 *     description: "{ pointsPerRupee, minPoints, maxPointsPerOrder, reserveMinutes, services: { seva: { enabled, maxPercent }, registration: {...} } }"
 * /api/v1/admin/rewards/restore:
 *   post:
 *     tags: [Wallet]
 *     summary: Give back the points spent on a cancelled or refunded order (admin, payments.refund)
 *     description: "{ service, orderId, share (0.01-1, default 1 = all), reason }. Never gives back more than was spent, however often it is called."
 */
export const adminRewardsRouter = Router();

adminRewardsRouter.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const period = ["day", "week", "month"].includes(req.query.period) ? req.query.period : "day";
    sendSuccess(res, { data: await rewardStats(period) });
  }),
);

adminRewardsRouter.get(
  "/config",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await readConfig() });
  }),
);

adminRewardsRouter.put(
  "/config",
  validate(redemptionConfigSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Saved. The new limits apply to payments from now on.", data: await saveConfig(req.validated, req.user.id) });
  }),
);

adminRewardsRouter.post(
  "/restore",
  validate(restorePointsSchema),
  asyncHandler(async (req, res) => {
    const { service, orderId, share, reason } = req.validated;
    const points = await refund(service, orderId, share, { reason, adminId: req.user.id });
    sendSuccess(res, {
      message: points > 0 ? `${points} points given back.` : "Nothing to give back: no points were spent on this order, or they are already back.",
      data: { points },
    });
  }),
);
