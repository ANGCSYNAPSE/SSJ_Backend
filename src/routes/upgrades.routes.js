import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { UserModel } from "../models/user.model.js";
import { upgradeDeclineSchema, upgradeDecisionSchema, upgradeLevelsSchema, upgradeOrderSchema, upgradeRecordSchema, upgradeVerifySchema } from "../validators/upgrades.validator.js";
import { adminList, approve, cancel, decline, myUpgrades, order, readLevels, recordOffline, saveLevels, verify } from "../services/upgrades.service.js";

/**
 * @openapi
 * /api/v1/upgrades/levels:
 *   get:
 *     tags: [Upgrades]
 *     summary: The member levels a member can upgrade to, biggest first, with their prices
 * /api/v1/me/upgrades:
 *   get:
 *     tags: [Upgrades]
 *     summary: My level, the levels I can move up to (with what each costs me) and my requests
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/upgrades/order:
 *   post:
 *     tags: [Upgrades]
 *     summary: Ask for a level and start paying for it
 *     description: "{ level, area?, note?, points? }. The price is the level's price less what the current level cost; points (optional) pay part of it, worked out on the server. Returns { request, checkout } (checkout is null while online payment is paused: the team collects the fee)."
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/upgrades/verify:
 *   post:
 *     tags: [Upgrades]
 *     summary: Confirm a payment Razorpay Checkout reports as done; the request then waits for the team's approval
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/upgrades:
 *   get:
 *     tags: [Upgrades]
 *     summary: Upgrade requests, waiting ones first (admin) — ?status=pending_approval|pending_payment|approved|rejected|cancelled
 * /api/v1/admin/upgrades/levels:
 *   put:
 *     tags: [Upgrades]
 *     summary: Change the member levels, their order and prices (admin)
 * /api/v1/admin/upgrades/{id}/approve:
 *   post: { tags: [Upgrades], summary: "Approve: the member's level changes (admin)" }
 * /api/v1/admin/upgrades/{id}/decline:
 *   post: { tags: [Upgrades], summary: "Decline with a reason: the money goes back through Razorpay (or is marked to return by hand) and so do the points (admin)" }
 * /api/v1/admin/upgrades/{id}/record-payment:
 *   post: { tags: [Upgrades], summary: "The fee was collected offline: the request goes to approval (admin)" }
 */
export const upgradesPublicRouter = Router();
upgradesPublicRouter.get(
  "/levels",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: (await readLevels()).filter((l) => l.enabled) });
  }),
);

export const meUpgradesRouter = Router();
meUpgradesRouter.use(requireAuth);

meUpgradesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await myUpgrades(req.user.id) });
  }),
);

meUpgradesRouter.post(
  "/order",
  validate(upgradeOrderSchema),
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    const result = await order(user, req.validated);
    sendSuccess(res, {
      status: 201,
      message: result.checkout ? "Order created." : "Your request is saved. The team will contact you about the fee.",
      data: result,
    });
  }),
);

meUpgradesRouter.post(
  "/verify",
  validate(upgradeVerifySchema),
  asyncHandler(async (req, res) => {
    const result = await verify(req.user.id, req.validated);
    sendSuccess(res, {
      status: result.confirming ? 202 : 200,
      message: result.confirming ? "Your payment is being confirmed. It will show on your profile shortly." : "Payment received. The team will review your upgrade.",
      data: result,
    });
  }),
);

meUpgradesRouter.post(
  "/:id/cancel",
  asyncHandler(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) throw ApiError.notFound();
    sendSuccess(res, { message: "Request cancelled.", data: await cancel(req.user.id, req.params.id) });
  }),
);

const STATUSES = ["pending_payment", "pending_approval", "approved", "rejected", "cancelled"];
const idOf = (req) => {
  if (!z.string().uuid().safeParse(req.params.id).success) throw ApiError.notFound("Request not found.");
  return req.params.id;
};

export const adminUpgradesRouter = Router();

adminUpgradesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const status = STATUSES.includes(req.query.status) ? req.query.status : null;
    sendSuccess(res, { data: await adminList({ status }) });
  }),
);

adminUpgradesRouter.get(
  "/levels",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await readLevels() });
  }),
);

adminUpgradesRouter.put(
  "/levels",
  validate(upgradeLevelsSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Saved. New requests use these prices; requests already made keep theirs.", data: await saveLevels(req.validated.levels, req.user.id) });
  }),
);

adminUpgradesRouter.post(
  "/:id/approve",
  validate(upgradeDecisionSchema),
  asyncHandler(async (req, res) => {
    const row = await approve(idOf(req), req.user.id, req.validated.note);
    sendSuccess(res, { message: `Approved. They are now a ${row.levelName}.`, data: row });
  }),
);

adminUpgradesRouter.post(
  "/:id/decline",
  validate(upgradeDeclineSchema),
  asyncHandler(async (req, res) => {
    const row = await decline(idOf(req), req.user.id, req.validated.reason);
    const back = [
      row.refundedAmount > 0 ? (row.refundStatus === "manual" ? `₹${row.refundedAmount.toLocaleString("en-IN")} to be returned by hand` : `₹${row.refundedAmount.toLocaleString("en-IN")} refund started`) : null,
      row.pointsBack > 0 ? `${row.pointsBack} points given back` : null,
    ].filter(Boolean);
    sendSuccess(res, { message: `Declined.${back.length ? ` ${back.join(", ")}.` : ""} The member was told.`, data: row });
  }),
);

adminUpgradesRouter.post(
  "/:id/record-payment",
  validate(upgradeRecordSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Payment recorded. The request now waits for approval.", data: await recordOffline(idOf(req), req.user.id, req.validated.reference) });
  }),
);
