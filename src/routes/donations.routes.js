import { randomUUID } from "node:crypto";
import { Router } from "express";
import { sql } from "../config/database.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { attachUserIfPresent } from "../middleware/auth.js";
import { NotificationModel } from "../models/notification.model.js";
import { documentPdf } from "../services/document.service.js";
import { missingColumn, publicSeva, sevaDocument } from "../services/seva.service.js";
import { emailDonationReceipt } from "../services/receipt.service.js";
import express from "express";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { validate, validateQuery } from "../middleware/validate.js";
import { DonationModel } from "../models/donation.model.js";
import { getSevaChanges, saveSevaChange } from "../models/sevaCatalogue.model.js";
import { sevaAvailabilitySchema, createDonationOrderSchema, editSevaSchema, recordSevaSchema, scheduleSevaSchema, sevaCardSchema, publicCalendarQuerySchema, sevaScheduleQuerySchema, sevaSlotsKeySchema, sevaSlotsSchema, sevaSlugSchema, verifyDonationSchema } from "../validators/donations.validator.js";
import { assertSevaAvailability, publicCalendar, bookedDays, readSlots, saveSlots, scheduleSeva, slotsFor } from "../services/sevaSchedule.service.js";
import { createRazorpayOrder, verifyPaymentSignature, verifyWebhookSignature } from "../services/razorpay.service.js";
import { confirm as confirmPoints, planPayment, refund as refundPoints, release as releasePoints, reserve as reservePoints } from "../services/wallet.service.js";

/**
 * @openapi
 * /api/v1/donations/create-order:
 *   post:
 *     tags: [Donations]
 *     summary: Create a Razorpay order for a donation
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount, cause, donorName]
 *             properties:
 *               amount: { type: number, description: Amount in rupees }
 *               cause: { type: string }
 *               donorName: { type: string }
 *               email: { type: string, format: email }
 *               phone: { type: string }
 *               anonymous: { type: boolean, default: false }
 *               wantReceipt: { type: boolean, default: true }
 *     responses:
 *       201:
 *         description: Order created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 orderId: { type: string }
 *                 amount: { type: integer }
 *                 currency: { type: string }
 *                 keyId: { type: string }
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 * /api/v1/donations/verify:
 *   post:
 *     tags: [Donations]
 *     summary: Verify a Razorpay payment signature
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [razorpay_order_id, razorpay_payment_id, razorpay_signature]
 *             properties:
 *               razorpay_order_id: { type: string }
 *               razorpay_payment_id: { type: string }
 *               razorpay_signature: { type: string }
 *     responses:
 *       200: { description: Verified }
 *       400: { description: Signature mismatch or validation failed }
 * /api/v1/donations/feed:
 *   get:
 *     tags: [Donations]
 *     summary: Public live feed of recent paid donations (latest 20). For "Seva of Own Wish" (sevaType your-choice) each item also carries the wish the donor wrote, unless they chose to keep the offering private.
 *     parameters:
 *       - { in: query, name: sevaType, schema: { type: string }, description: "Only the offerings of this seva" }
 *     responses:
 *       200: { description: Donation feed }
 * /api/v1/admin/donations:
 *   get:
 *     tags: [Donations]
 *     summary: List donations (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [created, paid, failed] }
 *     responses:
 *       200: { description: List of donations }
 *   post:
 *     tags: [Donations]
 *     summary: Record a seva received outside the website, for a person (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Seva recorded }
 *       400: { description: Validation failed }
 * /api/v1/admin/donations/{id}:
 *   patch:
 *     tags: [Donations]
 *     summary: Edit a seva's title, names, wish, account and website visibility (admin). Amount, date and payment details only for recorded sevas.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: Saved }
 *   delete:
 *     tags: [Donations]
 *     summary: Remove a seva the team recorded (admin). Online payments cannot be deleted.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: Removed }
 * /api/v1/admin/donations/{id}/document:
 *   get:
 *     tags: [Donations]
 *     summary: The PDF receipt of a paid seva (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: The receipt }
 * /api/v1/donations/catalogue:
 *   get:
 *     tags: [Donations]
 *     summary: What has been changed on the "Give Seva" cards, by seva
 *     responses:
 *       200: { description: "{ [slug]: { title?, hindi?, about?, offerings? } }" }
 * /api/v1/admin/donations/catalogue/{slug}:
 *   put:
 *     tags: [Donations]
 *     summary: Change a seva card's name, words and suggested amounts (admin). An empty body restores the website's own.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: All changes }
 *       400: { description: Validation failed }
 * /api/v1/admin/donations/{id}/receipt:
 *   get:
 *     tags: [Donations]
 *     summary: Get an 80G-style receipt for a paid donation (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Receipt }
 *       404: { description: Not found, or not paid yet }
 * /api/v1/donations/webhook:
 *   post:
 *     tags: [Donations]
 *     summary: Razorpay webhook (payment.captured / payment.failed)
 *     description: Verified via the `x-razorpay-signature` header against the raw request body.
 *     responses:
 *       200: { description: Received }
 *       400: { description: Invalid webhook signature }
 */
/**
 * Real money flow. Order creation and signature verification talk to
 * Razorpay; a Donation record is persisted at every step.
 * Mounted at /api/v1/donations.
 */
export const donationsRouter = Router();

/** Listing donations and issuing receipts. Mounted at /api/v1/admin/donations. */
export const adminDonationsRouter = Router();

donationsRouter.post(
  "/create-order",
  attachUserIfPresent,
  validate(createDonationOrderSchema),
  asyncHandler(async (req, res) => {
    const { amount, points, cause, donorName, email, phone, anonymous, wantReceipt, sevaType, occasion, dedicatedTo, message, preferredDate, preferredDates, preferredTime, city, payMethod, instructions, gotra, attend, updates, witness, witnessTime, videoNumber } =
      req.validated;
    const requestedDates = [...(preferredDates ?? (preferredDate ? [preferredDate] : []))].sort();
    const firstRequestedDate = requestedDates[0];
    await assertSevaAvailability(requestedDates, preferredTime);
    // Points: the discount is worked out here from the real balance, never taken from the browser.
    const plan = await planPayment(req.user, "seva", amount, points);
    const charge = plan ? plan.payable : amount;

    const order = await createRazorpayOrder({
      amountInPaise: Math.round(charge * 100),
      receipt: `donation_${Date.now()}`,
      notes: {
        cause,
        donor_name: donorName,
        anonymous: String(anonymous),
        ...(sevaType ? { seva: sevaType } : {}),
        ...(plan ? { price: String(amount), points: String(plan.points), points_discount: String(plan.discount) } : {}),
      },
    });

    // Held until the payment finishes: spent if it succeeds, free again if it fails or is abandoned.
    if (plan) await reservePoints(req.user.id, "seva", order.id, plan);

    const row = {
      amountInRupees: charge,
      ...(plan ? { originalAmount: amount, pointsRedeemed: plan.points, pointsDiscount: plan.discount } : {}),
      cause,
      donorName,
      email,
      phone,
      anonymous,
      wantReceipt,
      sevaType,
      occasion,
      dedicatedTo,
      message,
      preferredDate: firstRequestedDate,
      preferredDates: requestedDates.length > 1 ? requestedDates : undefined,
      city,
      payMethod,
      instructions,
      gotra,
      attend,
      updates,
      witness,
      witnessTime,
      videoNumber,
      razorpayOrderId: order.id,
      status: "created",
    };
    // the day and time asked for wait for the team (migration 084); before that migration the rest is still saved
    const timing = firstRequestedDate ? { preferredTime: preferredTime ?? "any", scheduleStatus: "requested" } : {};
    const created = await DonationModel.create({ ...row, ...timing })
      .catch((error) => {
        if (!missingColumn(error) || !firstRequestedDate) throw error;
        if (requestedDates.length > 1) throw ApiError.serviceUnavailable("The database needs its update first: run npm run migrate on the backend.");
        return DonationModel.create(row);
      })
      .catch(async (error) => {
        if (plan) await releasePoints("seva", order.id);
        throw error;
      });

    // Someone signed in: the seva is theirs even if they typed another email. Never a reason to stop the payment.
    if (req.user) {
      await sql(`UPDATE donations SET user_id = $2 WHERE id = $1`, [created.id, req.user.id]).catch((error) => {
        if (!missingColumn(error)) console.error("[donations] not linked to the account:", error.message);
      });
    }

    sendSuccess(res, {
      status: 201,
      message: "Order created.",
      data: {
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        keyId: env.razorpay.keyId,
        price: amount,
        points: plan?.points ?? 0,
        discount: plan?.discount ?? 0,
        payable: charge,
      },
    });
  }),
);

donationsRouter.post(
  "/availability",
  validate(sevaAvailabilitySchema),
  asyncHandler(async (req, res) => {
    await assertSevaAvailability(req.validated.dates, req.validated.time);
    sendSuccess(res, { data: { available: true } });
  }),
);

donationsRouter.get(
  "/calendar",
  validateQuery(publicCalendarQuerySchema),
  asyncHandler(async (req, res) => {
    const { from, days } = req.validatedQuery;
    sendSuccess(res, { data: await publicCalendar(from, days) });
  }),
);

/* What is booked for a seva over some days (counts only, never names), so a devotee can choose a day and time. */
donationsRouter.get(
  "/schedule",
  validateQuery(sevaScheduleQuerySchema),
  asyncHandler(async (req, res) => {
    const { seva, from, days } = req.validatedQuery;
    const [slots, booked] = await Promise.all([slotsFor(seva), bookedDays(seva, from, days)]);
    sendSuccess(res, { data: { slots, days: booked } });
  }),
);

donationsRouter.post(
  "/verify",
  validate(verifyDonationSchema),
  asyncHandler(async (req, res) => {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.validated;

    const verified = verifyPaymentSignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });

    if (!verified) {
      return res.status(400).json({ verified: false, message: "Signature mismatch" });
    }

    const donation = await DonationModel.findOne("razorpay_order_id = $1", [razorpay_order_id]);
    if (donation) {
      await DonationModel.update(donation.id, {
        status: "paid",
        razorpayPaymentId: razorpay_payment_id,
      });
      await confirmPoints("seva", razorpay_order_id); // the points held for it are now spent
      await emailDonationReceipt(donation.id); // once, even if the webhook reports it too
    }

    sendSuccess(res, { message: "Verified.", data: { verified: true } });
  }),
);

/* What the team has changed on the "Give Seva" cards; the website lays it over its own. */
donationsRouter.get(
  "/catalogue",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await getSevaChanges() });
  }),
);

donationsRouter.get(
  "/feed",
  asyncHandler(async (req, res) => {
    const only = typeof req.query.sevaType === "string" ? req.query.sevaType : null;
    const paid = (await DonationModel.list("status = 'paid'")).filter((d) => d.showOnSite !== false && (!only || d.sevaType === only));
    sendSuccess(res, { data: paid.slice(0, 20).map(publicSeva) });
  }),
);

/** Each seva with the account it belongs to (linked, or matched by email). Newest first. */
async function listSevas(status) {
  const where = status ? "WHERE d.status::text = $1" : "";
  const params = status ? [status] : [];
  const query = (owner) =>
    sql(
      `SELECT d.*, a.id AS account_id, a.full_name AS account_name
         FROM donations d
         LEFT JOIN LATERAL (SELECT u.id, u.full_name FROM users u WHERE u.deleted_at IS NULL AND ${owner} LIMIT 1) a ON TRUE
         ${where}
        ORDER BY d.created_at DESC LIMIT 2000`,
      params,
    );
  try {
    return await query("(u.id = d.user_id OR (d.user_id IS NULL AND lower(u.email) = lower(d.email)))");
  } catch (error) {
    if (!missingColumn(error)) throw error;
    return query("lower(u.email) = lower(d.email)");
  }
}

adminDonationsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" && ["created", "paid", "failed"].includes(req.query.status) ? req.query.status : null;
    sendSuccess(res, { data: (await listSevas(status)).map(rowToEntity) });
  }),
);

const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";

/** Saving uses the columns of migration 056; before it has run, say so plainly. */
const saving = (work) =>
  work().catch((error) => {
    if (missingColumn(error)) throw ApiError.serviceUnavailable(NEEDS_UPDATE);
    throw error;
  });

const findSeva = async (id) => {
  const donation = /^[0-9a-f-]{36}$/i.test(id) ? await DonationModel.findById(id) : null;
  if (!donation) throw ApiError.notFound("Seva not found.");
  return donation;
};

const findAccount = async (userId) => {
  const [user] = await sql(`SELECT id, full_name, email, mobile FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  if (!user) throw ApiError.badRequest("That account was not found.", [{ field: "userId", message: "That account was not found." }]);
  return user;
};

/** Noon on the day given; today's entries take the present moment, so they come first in the lists. */
const momentOf = (day) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return !day || day === today ? new Date().toISOString() : new Date(`${day}T12:00:00+05:30`).toISOString();
};

const tellOwner = (donation) =>
  NotificationModel.notify(donation.userId, {
    category: "seva",
    title: "Your seva is recorded 🙏",
    message: `Your ${donation.cause} of ₹${Number(donation.amountInRupees).toLocaleString("en-IN")} has been recorded. The receipt is on your profile, under Payments & seva.`,
    link: "/profile#payments",
    dedupeKey: `seva-${donation.id}-${donation.userId}`,
  });

/* A seva's card: its name, words and suggested amounts. An empty body puts it back as the website has it. */
adminDonationsRouter.put(
  "/catalogue/:slug",
  validate(sevaCardSchema),
  asyncHandler(async (req, res) => {
    const slug = sevaSlugSchema.safeParse(req.params.slug);
    if (!slug.success) throw ApiError.notFound("Seva not found.");
    const changes = await saveSevaChange(slug.data, req.validated, req.user.id);
    sendSuccess(res, { message: "Seva card saved.", data: changes });
  }),
);

/* A seva received outside the website (cash, UPI to the team, a cheque), recorded for someone. */
adminDonationsRouter.post(
  "/",
  validate(recordSevaSchema),
  asyncHandler(async (req, res) => {
    const { amount, receivedOn, method, sendReceipt, userId, email, phone, ...fields } = req.validated;
    const account = userId ? await findAccount(userId) : null;
    const when = momentOf(receivedOn);

    const donation = await saving(() =>
      DonationModel.create({
        ...fields,
        amountInRupees: amount,
        email: email ?? account?.email ?? null,
        phone: phone ?? account?.mobile ?? null,
        userId: account?.id ?? null,
        wantReceipt: sendReceipt,
        payMethod: method,
        source: "manual",
        recordedBy: req.user.id,
        razorpayOrderId: `manual_${randomUUID()}`,
        status: "paid",
        paidAt: when,
        createdAt: when,
      }),
    );
    if (donation.userId) await tellOwner(donation);
    if (sendReceipt) await emailDonationReceipt(donation.id);
    sendSuccess(res, { status: 201, message: "Seva recorded.", data: donation });
  }),
);

/* Correcting a seva: its title and the other words, who it belongs to, and whether the website shows it. */
adminDonationsRouter.patch(
  "/:id",
  validate(editSevaSchema),
  asyncHandler(async (req, res) => {
    const donation = await findSeva(req.params.id);
    const { amount, receivedOn, method, reference, ...patch } = req.validated;

    const money = [amount, receivedOn, method, reference].some((v) => v !== undefined);
    if (money && donation.source !== "manual") {
      throw ApiError.badRequest("The amount, date and payment details of an online payment cannot be changed.");
    }
    if (patch.userId) await findAccount(patch.userId);

    const updated = await saving(() =>
      DonationModel.update(donation.id, {
        ...patch,
        amountInRupees: amount,
        payMethod: method,
        reference,
        ...(receivedOn ? { paidAt: momentOf(receivedOn), createdAt: momentOf(receivedOn) } : {}),
      }),
    );
    if (patch.userId && patch.userId !== donation.userId && updated.status === "paid") await tellOwner(updated);
    sendSuccess(res, { message: "Seva saved.", data: updated });
  }),
);

/* The team's time slots: every seva's list, and saving one (an empty list for a seva goes back to the default). */
adminDonationsRouter.get(
  "/slots",
  asyncHandler(async (_req, res) => sendSuccess(res, { data: await readSlots() })),
);
adminDonationsRouter.put(
  "/slots/:seva",
  validate(sevaSlotsSchema),
  asyncHandler(async (req, res) => {
    const key = sevaSlotsKeySchema.safeParse(req.params.seva);
    if (!key.success) throw ApiError.badRequest("Unknown seva.");
    sendSuccess(res, { message: "Time slots saved.", data: await saveSlots(key.data, req.validated.slots, req.user.id) });
  }),
);

/* The team sets the day and time of a seva (any day and range, to balance the sevas) and approves it: the devotee is told. */
adminDonationsRouter.post(
  "/:id/schedule",
  validate(scheduleSevaSchema),
  asyncHandler(async (req, res) => {
    const donation = await findSeva(req.params.id);
    const { seva, told } = await scheduleSeva(donation.id, req.validated, req.user.id);
    const how = [told.account && "in their account", told.email && "by email"].filter(Boolean).join(" and ");
    sendSuccess(res, { message: how ? `Scheduled. They were told ${how}.` : "Scheduled. They have no account or email to tell.", data: seva });
  }),
);

/* Only an entry the team made can be removed. An online payment stays in the books; it can be hidden from the website. */
adminDonationsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const donation = await findSeva(req.params.id);
    if (donation.source !== "manual") throw ApiError.badRequest("An online payment cannot be deleted. You can hide it from the website instead.");
    await DonationModel.remove(donation.id);
    sendSuccess(res, { message: "Seva removed." });
  }),
);

adminDonationsRouter.get(
  "/:id/document",
  asyncHandler(async (req, res) => {
    const document = sevaDocument(await findSeva(req.params.id));
    const pdf = documentPdf(document);
    res
      .status(200)
      .set({ "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "Content-Disposition": `inline; filename="${document.fileName}.pdf"`, "Cache-Control": "private, no-store" })
      .send(pdf);
  }),
);

adminDonationsRouter.get(
  "/:id/receipt",
  asyncHandler(async (req, res) => {
    const donation = await DonationModel.findById(req.params.id);
    if (!donation || donation.status !== "paid") throw ApiError.notFound();
    sendSuccess(res, {
      data: {
        receiptNo: `SSJ-${donation.id.slice(0, 8).toUpperCase()}`,
        donorName: donation.anonymous ? "Anonymous" : donation.donorName,
        amountInRupees: donation.amountInRupees,
        cause: donation.cause,
        paidAt: donation.updatedAt,
        paymentId: donation.razorpayPaymentId,
      },
    });
  }),
);

/**
 * Razorpay's webhook needs the RAW request body to verify its HMAC
 * signature, so this route must be mounted with `express.raw()` BEFORE the
 * app's global `express.json()` middleware — see app.js. Exported
 * separately from `donationsRouter` for that reason.
 */
export const donationsWebhookRouter = Router();

donationsWebhookRouter.post(
  "/donations/webhook",
  express.raw({ type: "*/*" }),
  asyncHandler(async (req, res) => {
    const signature = req.headers["x-razorpay-signature"];
    const rawBody = req.body.toString("utf-8");

    if (typeof signature !== "string" || !verifyWebhookSignature(rawBody, signature)) {
      throw ApiError.badRequest("Invalid webhook signature");
    }

    const event = JSON.parse(rawBody);
    const orderId = event?.payload?.payment?.entity?.order_id;
    const paymentId = event?.payload?.payment?.entity?.id;

    if (orderId) {
      const donation = await DonationModel.findOne("razorpay_order_id = $1", [orderId]);
      if (donation) {
        // A late "failed" for an earlier attempt never undoes a seva that was paid.
        const status =
          event.event === "payment.captured" ? "paid" : event.event === "payment.failed" && donation.status !== "paid" ? "failed" : donation.status;
        await DonationModel.update(donation.id, {
          status,
          razorpayPaymentId: paymentId ?? donation.razorpayPaymentId,
        });
        if (event.event === "payment.captured") await confirmPoints("seva", orderId);
        else if (status === "failed") await releasePoints("seva", orderId); // the points held for it are free again
        if (status === "paid") await emailDonationReceipt(donation.id);

        // Refunded from the Razorpay dashboard: the same share of the points used comes back (never twice).
        const payment = event?.payload?.payment?.entity;
        if (event.event?.startsWith("refund.") && event.event !== "refund.failed" && payment?.amount > 0 && payment.amount_refunded > 0) {
          await refundPoints("seva", orderId, payment.amount_refunded / payment.amount, { reason: "Points given back: seva refunded" });
        }
      }
    }

    sendSuccess(res, { message: "Received.", data: { received: true, event: event.event } });
  }),
);
