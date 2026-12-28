import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { UserModel } from "../models/user.model.js";
import {
  upgradeAcceptSchema,
  upgradeDeclineSchema,
  upgradeDecisionSchema,
  upgradeLevelsSchema,
  upgradePaySchema,
  upgradeRecordSchema,
  upgradeRequestSchema,
  upgradeReviewSchema,
  upgradeVerifySchema,
} from "../validators/upgrades.validator.js";
import { accept, adminList, approve, cancel, decline, myUpgrades, pay, readLevels, recordOffline, request, saveLevels, seatsFor, setUnderReview, skipPayment, verify } from "../services/upgrades.service.js";
import { personDetails } from "../services/places.service.js";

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
 * /api/v1/me/upgrades/request:
 *   post:
 *     tags: [Upgrades]
 *     summary: Ask to serve at a place as a designation
 *     description: "{ level, area?, designation, otherDesignation?, note?, application?: { occupation, organisation?, experience?, about, why } }. otherDesignation goes with designation Other. Nothing is paid yet: the team approves it and sets the fee."
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/upgrades/seats:
 *   get:
 *     tags: [Upgrades]
 *     summary: "The posts at a place (?level=&area=), each with its places left, whether it is full and who holds it (with their card details)"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/upgrades/{id}/pay:
 *   post:
 *     tags: [Upgrades]
 *     summary: Pay the fee the team set for an approved request
 *     description: "{ points? }. Points (optional) pay part of it, worked out on the server. Returns { request, checkout } (checkout is null while online payment is paused: the team collects the fee)."
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/upgrades/{id}/skip-payment:
 *   post:
 *     tags: [Upgrades]
 *     summary: While online payment is paused, complete an approved request without paying now (the team collects the fee later)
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
 * /api/v1/admin/upgrades/{id}/accept:
 *   post: { tags: [Upgrades], summary: "Approve a new request and set its fee: { amount, note? }. 0 = no fee, done at once (admin)" }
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

meUpgradesRouter.get(
  "/seats",
  asyncHandler(async (req, res) => {
    const level = typeof req.query.level === "string" ? req.query.level.slice(0, 40) : "";
    const area = typeof req.query.area === "string" ? req.query.area.slice(0, 160) : "";
    const rows = await seatsFor(level, area);
    // the holders' card details, as on the team page (the phone number only of those who chose to show it)
    const details = await personDetails(
      rows.flatMap((d) => d.holders.map((h) => h.id)),
      { withPhone: true },
    ).catch(() => new Map());
    sendSuccess(res, { data: rows.map((d) => ({ ...d, holders: d.holders.map((h) => ({ ...h, person: details.get(h.id) ?? null })) })) });
  }),
);

meUpgradesRouter.post(
  "/request",
  validate(upgradeRequestSchema),
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    sendSuccess(res, { status: 201, message: "Your request is sent. The team will look at it and set the fee.", data: await request(user, req.validated) });
  }),
);

meUpgradesRouter.post(
  "/:id/pay",
  validate(upgradePaySchema),
  asyncHandler(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) throw ApiError.notFound();
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    const result = await pay(user, req.params.id, req.validated);
    sendSuccess(res, { message: result.checkout ? "Order created." : "The team will contact you to collect the fee.", data: result });
  }),
);

meUpgradesRouter.post(
  "/:id/skip-payment",
  asyncHandler(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) throw ApiError.notFound();
    const row = await skipPayment(req.user.id, req.params.id);
    sendSuccess(res, { message: `Done. You are now ${row.designation && row.designation !== "Member" ? `${row.designation}, ` : "a "}${row.levelName}. The team will collect the fee later.`, data: row });
  }),
);

meUpgradesRouter.post(
  "/verify",
  validate(upgradeVerifySchema),
  asyncHandler(async (req, res) => {
    const result = await verify(req.user.id, req.validated);
    sendSuccess(res, {
      status: result.confirming ? 202 : 200,
      message: result.confirming ? "Your payment is being confirmed. It will show on your profile shortly." : "Payment received.",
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

const STATUSES = ["requested", "pending_payment", "pending_approval", "approved", "rejected", "cancelled"];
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
  "/:id/accept",
  validate(upgradeAcceptSchema),
  asyncHandler(async (req, res) => {
    const row = await accept(idOf(req), req.user.id, req.validated);
    sendSuccess(res, {
      message: row.status === "approved" ? `Approved with no fee. They are now a ${row.levelName}.` : `Approved. They were asked to pay ₹${row.amount.toLocaleString("en-IN")}.`,
      data: row,
    });
  }),
);

adminUpgradesRouter.post(
  "/:id/review",
  validate(upgradeReviewSchema),
  asyncHandler(async (req, res) => {
    const row = await setUnderReview(idOf(req), req.user.id, req.validated.underReview);
    sendSuccess(res, { message: req.validated.underReview ? "Marked as under review. The devotee was told." : "No longer marked as under review.", data: row });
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
    sendSuccess(res, { message: `Declined.${back.length ? ` ${back.join(", ")}.` : ""} The devotee was told.`, data: row });
  }),
);

adminUpgradesRouter.post(
  "/:id/record-payment",
  validate(upgradeRecordSchema),
  asyncHandler(async (req, res) => {
    const row = await recordOffline(idOf(req), req.user.id, req.validated.reference);
    sendSuccess(res, { message: row.status === "approved" ? `Payment recorded. They are now a ${row.levelName}.` : "Payment recorded. The request now waits for approval.", data: row });
  }),
);
