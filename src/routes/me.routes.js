import { Router } from "express";
import { termOf } from "../services/upgrades.service.js";
import { z } from "zod";
import { sql } from "../config/database.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { forgetAccount } from "../middleware/accountStatus.js";
import { validate } from "../middleware/validate.js";
import { authLimiter } from "../middleware/rateLimiter.js";
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { RefreshTokens } from "../models/refreshToken.model.js";
import { sendSecurityNoticeEmail } from "../services/mail.service.js";
import { emailField, mobileField, passwordField } from "../validators/auth.validator.js";
import { setRefreshCookie, signAccessToken } from "../utils/tokens.js";
import { UserModel } from "../models/user.model.js";
import { NotificationModel } from "../models/notification.model.js";
import { findProfileByUser, listProfilesForUser } from "../models/profile.model.js";
import { feeStatusFor } from "./payments.routes.js";
import { VolunteerModel, toVolunteer } from "../models/volunteer.model.js";
import { REQUIRED_FIELDS } from "../validators/profiles.validator.js";
import { cleanLinks, socialLinksSchema } from "../validators/socialLinks.js";
import { donationsOfUser, sevaReceiptNo } from "../services/seva.service.js";
import { sevaDayOf } from "../services/sevaSchedule.service.js";
import { isVolunteerOnly } from "../services/access.service.js";
import { standingOfOne } from "../services/standing.service.js";
import { clearTries, takeTry } from "../services/signInTries.service.js";
import { checkCode, sendCode, setTwoStep } from "../services/twoStep.service.js";
import { smsAvailable } from "../services/sms.service.js";
import { mainAccountIdNow } from "../services/referrals.service.js";

/** The signed-in user's own account page. Mounted at /api/v1/me. */
export const meRouter = Router();

/** A day as YYYY-MM-DD, not in the future; empty clears it. */
const day = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Please choose a date.")
  .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v) <= new Date() && v >= "1900-01-01", "Please choose a real date, not in the future.")
  .nullable()
  .optional()
  .or(z.literal("").transform(() => null));

const person = z.object({
  name: z.string().trim().min(1, "Please write the name.").max(120),
  dateOfBirth: day,
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
});

/** The optional personal and family details (migration 071). */
const personalFields = {
  dateOfBirth: day,
  anniversary: day,
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  occupation: z.string().trim().max(80).nullable().optional(),
  maritalStatus: z.enum(["single", "married", "widowed", "other"]).nullable().optional(),
  spouse: person.extend({ mobile: z.string().trim().regex(/^\d{10}$/, "Enter a 10-digit mobile number.").nullable().optional().or(z.literal("").transform(() => null)) }).nullable().optional(),
  children: z.array(person).max(12).optional(),
  cardLayout: z.enum(["left", "right"]).optional(),
  whatsappSame: z.boolean().optional(),
  whatsapp: z.string().trim().regex(/^\d{10}$/, "Enter a 10-digit WhatsApp number.").nullable().optional().or(z.literal("").transform(() => null)),
};
const PERSONAL_COLUMNS = { dateOfBirth: "date_of_birth", anniversary: "anniversary", gender: "gender", occupation: "occupation", maritalStatus: "marital_status", spouse: "spouse", children: "children", cardLayout: "card_layout", whatsappSame: "whatsapp_same", whatsapp: "whatsapp" };
const JSON_COLUMNS = new Set(["spouse", "children"]);

/** The personal details as the page uses them. Read through to_jsonb, so the page still works before migration 071 is run. */
const personalOf = (row) => {
  const j = row ?? {};
  const date = (v) => (v ? String(v).slice(0, 10) : null);
  return {
    dateOfBirth: date(j.date_of_birth),
    anniversary: date(j.anniversary),
    gender: j.gender ?? null,
    occupation: j.occupation ?? null,
    maritalStatus: j.marital_status ?? null,
    spouse: j.spouse ?? null,
    children: Array.isArray(j.children) ? j.children : [],
    cardLayout: j.card_layout === "right" ? "right" : "left",
    whatsappSame: j.whatsapp_same !== false,
    whatsapp: j.whatsapp ?? null,
  };
};

const updateAccountSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    location: z.string().trim().max(120).nullable().optional(),
    avatarUrl: z.string().trim().url().max(500).nullable().optional(),
    bio: z.string().trim().max(300).nullable().optional(),
    socialLinks: socialLinksSchema.optional(),
    address: z.string().trim().max(250).nullable().optional(),
    ...personalFields,
  })
  .strict();

/** Share of the required details that are filled in, 0-100. */
const percent = (total, missing) => (total === 0 ? 100 : Math.round(((total - missing) / total) * 100));

/**
 * @openapi
 * /api/v1/me/dashboard:
 *   get:
 *     tags: [Me]
 *     summary: Everything for the signed-in user's dashboard in one call
 *     description: >
 *       The account, how complete it is, every category profile with its full details and the
 *       list of required details still missing, unread messages from the team, and the user's
 *       paid donations (matched by the account email).
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ account, completion, profiles[], notifications, donations }" }
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 * /api/v1/me:
 *   patch:
 *     tags: [Me]
 *     summary: Edit your own name, location or photo
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               fullName: { type: string }
 *               location: { type: string, nullable: true }
 *               avatarUrl: { type: string, format: uri, nullable: true }
 *               bio: { type: string, nullable: true, description: "A few words about yourself (300 characters)" }
 *               socialLinks: { type: object, description: "youtube, instagram, facebook, x, linkedin, website: each an https link on that platform, or empty to remove" }
 *     responses:
 *       200: { description: Updated account }
 */
meRouter.get(
  "/dashboard",
  requireAuth,
  asyncHandler(async (req, res) => {
    const found = await UserModel.findById(req.user.id);
    if (!found) throw ApiError.notFound("Account not found.");
    const [extra] = await sql(
      `SELECT bio, social_links, to_jsonb(users) ? 'address' AS has_address, to_jsonb(users) ->> 'address' AS address,
              to_jsonb(users) ? 'date_of_birth' AS has_personal, to_jsonb(users) AS j
         FROM users WHERE id = $1`,
      [found.id],
    );
    // `address` (and the personal details) are left out entirely while the database does not have them, so the form does not
    // offer to save them.
    const user = {
      ...found,
      bio: extra?.bio ?? null,
      socialLinks: extra?.social_links ?? {},
      ...(extra?.has_address && { address: extra.address ?? null }),
      ...(extra?.has_personal && { personal: personalOf(extra.j) }),
    };

    const summaries = await listProfilesForUser(user.id);
    const profiles = await Promise.all(
      summaries.map(async ({ category, status, isComplete, missing }) => {
        const data = await findProfileByUser(category, user.id);
        const required = REQUIRED_FIELDS[category] ?? [];
        const missingList = missing ?? [];
        return {
          category,
          status,
          isComplete,
          missing: missingList,
          requiredCount: required.length,
          completion: percent(required.length, missingList.length),
          data,
        };
      }),
    );

    // The account itself: name, email, mobile are always there; these are the optional extras.
    const married = user.personal?.maritalStatus === "married";
    const accountChecks = [
      { key: "avatarUrl", filled: Boolean(user.avatarUrl) },
      { key: "location", filled: Boolean(user.location) },
      ...(user.address !== undefined ? [{ key: "address", filled: Boolean(user.address) }] : []),
      // asked for only while a code can be texted (or the number is verified already)
      ...(user.mobileVerified || smsAvailable() ? [{ key: "mobileVerified", filled: Boolean(user.mobileVerified) }] : []),
      ...(user.personal
        ? [
            { key: "dateOfBirth", filled: Boolean(user.personal.dateOfBirth) },
            { key: "gender", filled: Boolean(user.personal.gender) },
            { key: "maritalStatus", filled: Boolean(user.personal.maritalStatus) },
            ...(married ? [{ key: "anniversary", filled: Boolean(user.personal.anniversary) }, { key: "spouse", filled: Boolean(user.personal.spouse?.name) }] : []),
          ]
        : []),
    ];
    const required = profiles.reduce((sum, p) => sum + p.requiredCount, 0) + accountChecks.length;
    const missing = profiles.reduce((sum, p) => sum + p.missing.length, 0) + accountChecks.filter((c) => !c.filled).length;

    const registrationFee = await feeStatusFor(user.id);
    const volunteer = toVolunteer(await VolunteerModel.findByUser(user.id));
    const [unread, sevas, volunteerOnly, mainId, standing] = await Promise.all([NotificationModel.listUnread(user.id, 5), donationsOfUser(user), isVolunteerOnly(user.id), mainAccountIdNow(), standingOfOne(user.id)]);
    const total = sevas.reduce((sum, d) => sum + Number(d.amountInRupees), 0);

    // What the person gave in each of the last six months (zero where nothing), for the chart on their profile.
    const byMonth = new Map();
    for (const d of sevas) {
      const month = new Date(d.createdAt).toISOString().slice(0, 7);
      byMonth.set(month, (byMonth.get(month) ?? 0) + Number(d.amountInRupees));
    }
    const monthly = Array.from({ length: 6 }, (_, i) => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - (5 - i));
      const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      return { month, total: byMonth.get(month) ?? 0 };
    });

    sendSuccess(res, {
      data: {
        account: user,
        // Devotee: the registration fee is paid. Posts, art and volunteering are tags.
        isDevotee: standing.isDevotee,
        tags: standing.tags,
        // whether the phone can be verified just now (texting codes is set up)
        phoneVerification: smsAvailable(),
        // "volunteer": a free volunteer account that has done nothing else yet, shown a short profile. "full": everyone else.
        access: volunteerOnly ? "volunteer" : "full",
        // the foundation's own account at the top of the referral tree (only it is ever told so)
        isMainAccount: mainId === user.id,
        // the post they hold from a member upgrade while its year runs: no other upgrade can be asked for until it ends
        upgradeTerm: await termOf(user.id),
        // the posts they hold in the teams ("President" of "Shimla"), the most senior first, for the top of the profile
        posts: await sql(
          `SELECT d.name AS designation, b.name AS place, b.type AS place_type, b.team FROM team_appointments a
             JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
            WHERE a.user_id = $1 AND a.status = 'approved' AND (a.valid_until IS NULL OR a.valid_until > NOW())
            ORDER BY d.rank, a.decided_at DESC LIMIT 3`,
          [user.id],
        )
          .then((rows) => rows.map((r) => ({ designation: r.designation, place: r.place, placeType: r.place_type, team: r.team })))
          .catch(() => []),
        completion: {
          percent: percent(required, missing),
          missingAccount: accountChecks.filter((c) => !c.filled).map((c) => c.key),
          account: accountChecks,
        },
        profiles,
        volunteer: volunteer ?? undefined,
        registrationFee,
        notifications: { unread: unread.length, recent: unread },
        donations: {
          count: sevas.length,
          total,
          monthly,
          recent: sevas.slice(0, 5).map((d) => ({
            id: d.id,
            amount: Number(d.amountInRupees),
            cause: d.cause,
            createdAt: d.createdAt,
          })),
        },
      },
    });
  }),
);

/*
 * Every payment of the signed-in person in one list: registration fee payments and sevas, newest first, each with what
 * a receipt needs.
 */
meRouter.get(
  "/transactions",
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    const [fees, sevas, upgrades] = await Promise.all([
      sql(`SELECT * FROM registration_payments WHERE user_id = $1 AND status IN ('paid', 'failed') ORDER BY created_at DESC`, [user.id]),
      donationsOfUser(user, ["paid", "failed"]),
      // member upgrade fees that were paid (online, or recorded by the team), refunds included
      sql(
        `SELECT id, level_name, designation, area, payable, refunded_amount, pay_method, offline_reference, razorpay_payment_id, paid_at, status
           FROM member_upgrades WHERE user_id = $1 AND paid_at IS NOT NULL AND payable > 0 ORDER BY paid_at DESC`,
        [user.id],
      ).catch(() => []),
    ]);
    const METHODS = ["cash", "upi", "bank", "cheque"];

    const items = [
      ...fees.map((p) => {
        const amount = Number(p.amount_in_rupees);
        const refunded = Number(p.refunded_amount ?? 0);
        const status = p.status !== "paid" ? "failed" : refunded <= 0 ? "paid" : refunded >= amount ? "refunded" : "part-refunded";
        return {
          id: p.id,
          type: "fee",
          title: "Registration fee",
          sevaType: null,
          dedicatedTo: null,
          amount,
          refunded,
          status,
          method: p.source === "manual" ? "team" : "online",
          reference: p.source === "manual" ? (p.note ?? null) : (p.razorpay_payment_id ?? null),
          receiptNo: p.status === "paid" ? p.receipt : null,
          date: p.paid_at ?? p.created_at,
        };
      }),
      ...sevas.map((d) => ({
        id: d.id,
        type: "seva",
        title: d.cause,
        sevaType: d.sevaType ?? null,
        dedicatedTo: d.dedicatedTo ?? null,
        amount: Number(d.amountInRupees),
        refunded: 0,
        status: d.status === "paid" ? "paid" : "failed",
        method: d.source === "manual" ? (d.payMethod ?? "team") : "online",
        reference: d.source === "manual" ? (d.reference ?? null) : (d.razorpayPaymentId ?? null),
        receiptNo: d.status === "paid" ? sevaReceiptNo(d.id) : null,
        date: d.paidAt ?? d.createdAt,
        // the day and time of the seva: asked for, or set by the team
        sevaDay: d.status === "paid" ? sevaDayOf(d) : null,
      })),
      ...upgrades.map((u) => {
        const amount = Number(u.payable);
        const refunded = Number(u.refunded_amount ?? 0);
        const said = String(u.offline_reference ?? "").trim().toLowerCase();
        return {
          id: u.id,
          type: "upgrade",
          title: `${u.designation && u.designation !== "Member" ? `${u.designation}, ` : ""}${u.level_name}${u.area ? ` · ${u.area}` : ""}`,
          sevaType: null,
          dedicatedTo: null,
          amount,
          refunded,
          status: refunded <= 0 ? "paid" : refunded >= amount ? "refunded" : "part-refunded",
          method: u.pay_method === "online" ? "online" : (METHODS.find((m) => said.startsWith(m)) ?? "team"),
          reference: u.pay_method === "online" ? (u.razorpay_payment_id ?? null) : (u.offline_reference ?? null),
          receiptNo: null,
          date: u.paid_at,
        };
      }),
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    const received = (type) => items.filter((i) => i.type === type && i.status !== "failed").reduce((sum, i) => sum + i.amount - i.refunded, 0);
    const fee = received("fee");
    const seva = received("seva");
    const upgrade = received("upgrade");
    sendSuccess(res, { data: { items, totals: { all: fee + seva + upgrade, fee, seva, upgrade, refunded: items.reduce((sum, i) => sum + i.refunded, 0) } } });
  }),
);

meRouter.patch(
  "/",
  requireAuth,
  validate(updateAccountSchema),
  asyncHandler(async (req, res) => {
    const { bio, socialLinks, address, ...all } = req.validated;
    const rest = Object.fromEntries(Object.entries(all).filter(([k]) => !(k in PERSONAL_COLUMNS)));
    const personal = Object.entries(all).filter(([k, v]) => k in PERSONAL_COLUMNS && v !== undefined);
    if (personal.length) {
      const sets = personal.map(([k], i) => `${PERSONAL_COLUMNS[k]} = $${i + 2}${JSON_COLUMNS.has(k) ? "::jsonb" : ""}`);
      const values = personal.map(([k, v]) => (JSON_COLUMNS.has(k) ? (v === null ? null : JSON.stringify(v)) : v));
      await sql(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, [req.user.id, ...values]).catch((error) => {
        if (error?.code === "42703") throw ApiError.serviceUnavailable("Family details cannot be saved yet. Please try again later.");
        throw error;
      });
    }
    const updated = Object.keys(rest).length ? await UserModel.update(req.user.id, rest) : await UserModel.findById(req.user.id);
    if (bio !== undefined) await sql(`UPDATE users SET bio = $2 WHERE id = $1`, [req.user.id, bio || null]);
    if (socialLinks !== undefined) await sql(`UPDATE users SET social_links = $2::jsonb WHERE id = $1`, [req.user.id, JSON.stringify(cleanLinks(socialLinks))]);
    if (address !== undefined) {
      await sql(`UPDATE users SET address = $2 WHERE id = $1`, [req.user.id, address || null]).catch((error) => {
        if (error?.code !== "42703") throw error;
      });
    }
    sendSuccess(res, { message: "Account updated.", data: updated });
  }),
);

/* ───────── Changing the sign-in details (needs the current password) ───────── */

const accountSchema = z
  .object({
    fullName: z.string().trim().min(2, "Please enter the full name.").max(120).optional(),
    mobile: mobileField.optional(),
    email: emailField.optional(),
    currentPassword: z.string().min(1).optional(),
  })
  .strict();

const passwordChangeSchema = z
  .object({
    currentPassword: z.string({ required_error: "Enter your current password." }).min(1, "Enter your current password."),
    newPassword: passwordField,
    confirmPassword: z.string({ required_error: "Please confirm the new password." }),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { path: ["confirmPassword"], message: "The new passwords do not match." });

/** The signed-in person's password must match before anything sensitive changes. */
async function requireCurrentPassword(userId, email, currentPassword) {
  await takeTry(`user:${userId}`);
  const record = await UserModel.findByEmailWithPassword(email);
  const ok = Boolean(currentPassword) && record && record.id === userId && (await bcrypt.compare(currentPassword, record.passwordHash));
  if (!ok) {
    throw ApiError.badRequest("Your current password is not right.", [{ field: "currentPassword", message: "Your current password is not right." }]);
  }
  await clearTries(`user:${userId}`);
  return record;
}

/**
 * @openapi
 * /api/v1/me/account:
 *   patch:
 *     tags: [Me]
 *     summary: Change your name, mobile number or sign-in email
 *     description: "Any signed-in user can change their name. Changing the email or mobile number is for administrators only (members would need a verification step) and needs the current password. A notice goes to the old email."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: The updated account }
 *       400: { description: Wrong current password or invalid values }
 *       403: { description: Not allowed for this account type }
 *       409: { description: Email or mobile already in use }
 * /api/v1/me/transactions:
 *   get:
 *     tags: [Me]
 *     summary: All your payments (registration fee and sevas) with totals and receipt numbers
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ items[], totals }" }
 * /api/v1/me/password:
 *   post:
 *     tags: [Me]
 *     summary: Change your password
 *     description: "Needs the current password. Every other signed-in session of the account is ended; this device stays signed in with the accessToken in the answer, which replaces the one it had."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Password changed }
 *       400: { description: Wrong current password or weak new password }
 */
meRouter.patch(
  "/account",
  requireAuth,
  authLimiter,
  validate(accountSchema),
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    const { fullName, mobile, email, currentPassword } = req.validated;

    const changesEmail = email !== undefined && email !== user.email;
    const changesMobile = mobile !== undefined && mobile !== user.mobile;

    if (changesEmail && user.role !== "admin") {
      throw ApiError.forbidden("Changing the email needs a verification step that is not available yet.");
    }
    // a new mobile number is theirs to set: it is then unverified until they confirm it with a code. The current password is
    // asked for when the account has one (an account made with Google may not).
    if (changesEmail) await requireCurrentPassword(user.id, user.email, currentPassword);
    else if (changesMobile) {
      const record = await UserModel.findByEmailWithPassword(user.email);
      if (record?.passwordHash) await requireCurrentPassword(user.id, user.email, currentPassword);
    }

    const conflicts = [];
    if (changesEmail) {
      const taken = await UserModel.findByEmail(email);
      if (taken && taken.id !== user.id) conflicts.push({ field: "email", message: "Another account already uses this email." });
    }
    if (changesMobile) {
      const taken = await UserModel.findByMobile(mobile);
      if (taken && taken.id !== user.id) conflicts.push({ field: "mobile", message: "Another account already uses this mobile number." });
    }
    if (conflicts.length > 0) throw ApiError.conflict("That is already in use.", conflicts);

    const patch = {};
    if (fullName !== undefined) patch.fullName = fullName;
    if (changesEmail) patch.email = email;
    if (changesMobile) patch.mobile = mobile;

    let updated;
    try {
      updated = await UserModel.update(user.id, patch);
    } catch (error) {
      if (error?.code === "23505") throw ApiError.conflict("That is already in use.");
      throw error;
    }

    if (changesMobile) {
      await sql(`UPDATE users SET mobile_verified_at = NULL WHERE id = $1`, [user.id]);
      await sql(`DELETE FROM mobile_otps WHERE user_id = $1`, [user.id]).catch(() => {});
      updated = { ...updated, mobileVerified: false, mobileVerifiedAt: null };
      sendSecurityNoticeEmail({ to: user.email, fullName: user.fullName, what: "mobile number", detail: `now ending ${String(mobile).slice(-3)}` }).catch((error) =>
        console.error("[mail] security notice failed:", error.message),
      );
    }
    // The old address is told, so a change made by someone else does not go unnoticed.
    if (changesEmail) {
      sendSecurityNoticeEmail({ to: user.email, fullName: user.fullName, what: "sign-in email", detail: `now ${email}` }).catch((error) =>
        console.error("[mail] security notice failed:", error.message),
      );
    }
    sendSuccess(res, { message: "Account updated.", data: updated });
  }),
);

meRouter.post(
  "/password",
  requireAuth,
  authLimiter,
  validate(passwordChangeSchema),
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.user.id);
    if (!user) throw ApiError.notFound("Account not found.");
    const { currentPassword, newPassword } = req.validated;

    const record = await requireCurrentPassword(user.id, user.email, currentPassword);
    if (await bcrypt.compare(newPassword, record.passwordHash)) {
      throw ApiError.badRequest("Choose a password you have not used for this account.", [
        { field: "newPassword", message: "The new password must be different from the current one." },
      ]);
    }

    await UserModel.setPassword(user.id, await bcrypt.hash(newPassword, env.bcryptRounds));
    // Every session signed in with the old password ends, on every device, and its access token stops working at once. This
    // device gets a new refresh token (cookie) and a new access token, so the person stays signed in here.
    await RefreshTokens.revokeAllForUser(user.id);
    forgetAccount(user.id);
    setRefreshCookie(res, await RefreshTokens.issue(user, { remember: true, ip: req.ip, userAgent: req.headers["user-agent"] }));

    sendSecurityNoticeEmail({ to: user.email, fullName: user.fullName, what: "password" }).catch((error) =>
      console.error("[mail] security notice failed:", error.message),
    );
    sendSuccess(res, { message: "Password changed.", data: { accessToken: signAccessToken(user) } });
  }),
);

/**
 * @openapi
 * /api/v1/me/two-step/{step}:
 *   post:
 *     tags: [Account]
 *     summary: Switch an admin's two-step sign-in on or off
 *     description: "start: emails a code, answers { challenge, email, minutes, resendAfterSeconds }. confirm: { challenge, code } switches it on. off: { currentPassword } switches it off. Admin accounts only."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: step, required: true, schema: { type: string, enum: [start, confirm, off] } }
 *     responses:
 *       200: { description: Done }
 *       400: { description: Wrong code or password }
 */
async function adminSelf(req) {
  const user = await UserModel.findById(req.user.id);
  if (user?.role !== "admin") throw ApiError.forbidden("Two-step sign-in is for admin accounts.");
  return user;
}
const twoStepNotice = (user, detail) =>
  sendSecurityNoticeEmail({ to: user.email, fullName: user.fullName, what: "two-step sign-in", detail }).catch((error) => console.error("[mail] security notice failed:", error.message));

meRouter.post(
  "/two-step/start",
  requireAuth,
  authLimiter,
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "We have emailed you a 6-digit code.", data: await sendCode(await adminSelf(req), { purpose: "turn_on" }) });
  }),
);

meRouter.post(
  "/two-step/confirm",
  requireAuth,
  authLimiter,
  validate(z.object({ challenge: z.string().uuid(), code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.") }).strict()),
  asyncHandler(async (req, res) => {
    const user = await adminSelf(req);
    const { userId } = await checkCode({ ...req.validated, purpose: "turn_on" });
    if (userId !== user.id) throw ApiError.badRequest("That code is not right or has expired. Please check it, or ask for a new one.");
    await setTwoStep(user.id, true);
    twoStepNotice(user, "it is now on");
    sendSuccess(res, { message: "Two-step sign-in is on.", data: { twoStep: true } });
  }),
);

meRouter.post(
  "/two-step/off",
  requireAuth,
  authLimiter,
  validate(z.object({ currentPassword: z.string().min(1, "Enter your current password.") }).strict()),
  asyncHandler(async (req, res) => {
    const user = await adminSelf(req);
    await requireCurrentPassword(user.id, user.email, req.validated.currentPassword);
    await setTwoStep(user.id, false);
    twoStepNotice(user, "it is now off");
    sendSuccess(res, { message: "Two-step sign-in is off.", data: { twoStep: false } });
  }),
);
